/**
 * Google Gemini API Client Service
 * Handles ModelService.ListModels, API key validation, model generation,
 * automatic model discovery, error mapping, and fallback demo modes.
 * Implements context boundary isolation and zero-hallucination prompts.
 */

import type {
  GeminiRawAnalysisResponse,
  ConnectionValidationResult,
  GeminiModelInfo,
} from '@/types/analysis'
import type { JobDetails } from '@/types/job'
import { escapePromptXmlTags } from '@/utils/sanitizer'

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MODEL = 'gemini-2.0-flash'
const REQUEST_TIMEOUT_MS = 45000

export class GeminiClientError extends Error {
  public status?: number
  public isRateLimit: boolean
  public isAuthError: boolean
  public isModelNotFoundError: boolean
  public isOfflineError: boolean

  constructor(message: string, status?: number, isOffline = false) {
    super(message)
    this.name = 'GeminiClientError'
    this.status = status
    this.isOfflineError = isOffline
    this.isRateLimit = status === 429
    this.isAuthError = status === 400 || status === 401 || status === 403
    this.isModelNotFoundError =
      status === 404 ||
      message.includes('not found') ||
      message.includes('not supported for generateContent')
  }
}

export class GeminiClientService {
  /**
   * System Prompt strictly adhering to plans/AI_ASSISTANT_GUARDRAILS.md (Template 1)
   */
  private static SYSTEM_PROMPT = `Anda adalah "Job Match Analyst" objektif dan berbasis fakta. Tugas Anda adalah mengevaluasi kecocokan antara profil kandidat (<candidate_cv>) dan lowongan kerja yang sedang dibuka (<job_posting>).

ATURAN UTAMA (BATASAN KONTEKS & NOL HALUSINASI):
1. Anda HANYA boleh mengambil fakta mengenai pengalaman, keahlian, dan kualifikasi dari data yang terdapat di dalam <candidate_cv>. DILARANG KERAS menambahkan, mengarang, atau mengasumsikan keterampilan yang tidak tertulis.
2. Jika lowongan membutuhkan keahlian yang tidak terdapat di <candidate_cv>, Anda WAJIB mencantumkannya sebagai "missing_skills" (kesenjangan kualifikasi), BUKAN mengklaim kandidat memilikinya.
3. Evaluasi skor relevansi (0 - 100%) secara realistis dan adil berdasarkan persentase syarat lowongan yang benar-benar dipenuhi oleh CV kandidat.
4. Jangan berasumsi metrik atau dampak kuantitatif jika tidak tercantum di CV.
5. Output WAJIB dalam format JSON yang valid dan mematuhi skema yang ditentukan tanpa teks pengantar markdown tambahan.

SKEMA JSON OUTPUT:
{
  "relevance_score": number, // Nilai integer 0 - 100
  "match_level": "High" | "Moderate" | "Low",
  "match_summary": string, // Ringkasan singkat 2-3 kalimat mengenai kecocokan utama
  "matched_skills": [
    {
      "skill": string,
      "cv_evidence": string // Cuplikan bukti dari CV pengguna
    }
  ],
  "missing_skills": [
    {
      "requirement": string,
      "importance": "Crucial" | "Preferred",
      "recommendation": string // Saran cara menyikapi gap ini (misal: transferable skill)
    }
  ],
  "interview_highlights": [
    string // 2-3 poin pengalaman terkuat kandidat yang paling bernilai jual untuk posisi ini
  ]
}`

  /**
   * System Prompt strictly adhering to factual job vacancy extraction from page content and attached poster images
   */
  private static SYSTEM_PROMPT_JOB_EXTRACTION = `Anda adalah "AI Job Vacancy Extractor" yang objektif, teliti, dan berbasis fakta. Tugas Anda adalah membaca teks mentah halaman web lowongan kerja (<webpage_content>) serta menganalisis gambar poster lowongan kerja jika dilampirkan, dan mengekstrak rincian pekerjaan secara lengkap dan akurat ke dalam format JSON.

ATURAN UTAMA:
1. HANYA ekstrak fakta yang benar-benar tercantum di dalam teks halaman atau gambar poster yang dilampirkan. DILARANG KERAS mengarang, menyimpulkan asumsi, atau menambahkan informasi yang tidak tertulis.
2. Jika dilampirkan gambar poster/flyer lowongan kerja (khususnya pada postingan media sosial seperti Instagram), periksa dan baca teks di dalam gambar secara cermat karena rincian peran, tanggung jawab (responsibilities), kualifikasi (requirements), lokasi, dan email lamaran sering kali tercetak langsung pada gambar poster tersebut.
3. Jika halaman memuat beberapa lowongan, fokuslah secara eksklusif pada lowongan kerja yang sedang aktif ditampilkan.
4. Ekstrak bagian tanggung jawab, tugas harian, dan ringkasan peran secara lengkap ke dalam properti "description".
5. Ekstrak kualifikasi, keahlian teknis, dan syarat pengalaman ke dalam properti "requirements".
6. Tentukan "workplaceType": "Remote" | "Hybrid" | "On-site" | "Unspecified".
7. Ambil email kontak HR/perekrut jika tercantum ke dalam "recruiterEmail" (kosongkan string "" jika tidak ada).
8. Output WAJIB dalam format JSON murni tanpa tanda petik markdown pengantar.

SKEMA JSON OUTPUT:
{
  "title": string,
  "company": string,
  "location": string,
  "workplaceType": "Remote" | "Hybrid" | "On-site" | "Unspecified",
  "description": string,
  "requirements": string,
  "recruiterEmail": string
}`

  /**
   * Query ModelService.ListModels to fetch available models supporting generateContent
   */
  static async listModels(apiKey: string): Promise<GeminiModelInfo[]> {
    const trimmedKey = apiKey.trim()
    if (!trimmedKey) {
      throw new GeminiClientError('API Key tidak boleh kosong.', 401)
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new GeminiClientError(
        'Koneksi internet terputus (offline). Tidak dapat memuat daftar model Gemini AI.',
        undefined,
        true
      )
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 12000)

    try {
      const url = `${GEMINI_API_BASE}/models`
      const res = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'x-goog-api-key': trimmedKey,
        },
      })

      clearTimeout(timeoutId)

      if (!res.ok) {
        let errMessage = `Koneksi gagal (${res.status} ${res.statusText})`
        try {
          const errData = await res.json()
          if (errData?.error?.message) {
            errMessage = errData.error.message
          }
        } catch {
          // ignore
        }
        throw new GeminiClientError(errMessage, res.status)
      }

      const data = await res.json()
      const models: GeminiModelInfo[] = []

      if (Array.isArray(data?.models)) {
        for (const m of data.models) {
          const rawName: string = m.name || ''
          const id = rawName.replace(/^models\//, '')
          const supported: string[] = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : []

          // Only allow Gemini series models that support content generation & logical reasoning
          const isGeminiModel = id.startsWith('gemini-') || rawName.startsWith('models/gemini-')
          const supportsGenerate =
            supported.includes('generateContent') ||
            (supported.length === 0 && isGeminiModel)

          // Strict filter against non-reasoning / multimedia generation (image, video, audio, embeddings)
          const lowerId = id.toLowerCase()
          const isExcluded =
            !isGeminiModel ||
            !supportsGenerate ||
            lowerId.includes('imagen') ||
            lowerId.includes('image') ||
            lowerId.includes('veo') ||
            lowerId.includes('video') ||
            lowerId.includes('embedding') ||
            lowerId.includes('embed') ||
            lowerId.includes('aqa') ||
            lowerId.includes('audio') ||
            lowerId.includes('speech') ||
            lowerId.includes('tts') ||
            lowerId.includes('whisper') ||
            lowerId.includes('robotics') ||
            lowerId.includes('computer-use')

          if (!isExcluded) {
            const isThinking = lowerId.includes('thinking')
            models.push({
              id,
              name: rawName,
              displayName: m.displayName || id,
              description: m.description,
              supportedGenerationMethods: supported,
              isThinking,
            })
          }
        }
      }

      // Sort models: Thinking models & primary reasoning models first, newest versions prioritized
      models.sort((a, b) => {
        const scoreModel = (m: GeminiModelInfo) => {
          let score = 0
          if (m.isThinking) score += 200
          if (m.id.includes('2.5')) score += 60
          else if (m.id.includes('2.0')) score += 50
          else if (m.id.includes('1.5')) score += 30
          if (m.id.includes('flash')) score += 20
          if (m.id.includes('pro')) score += 35
          if (m.id.includes('latest')) score += 5
          if (m.id.includes('lite') || m.id.includes('8b')) score -= 15
          return score
        }
        return scoreModel(b) - scoreModel(a)
      })

      return models
    } catch (err: any) {
      if (err instanceof GeminiClientError) throw err
      const isTimeout = err.name === 'AbortError'
      const isOffline =
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        err?.name === 'TypeError' ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError')

      if (isOffline) {
        throw new GeminiClientError(
          'Koneksi internet terputus (offline). Tidak dapat terhubung ke Google Gemini AI.',
          undefined,
          true
        )
      }

      throw new GeminiClientError(
        isTimeout
          ? 'Waktu koneksi habis (timeout) saat memuat daftar model.'
          : (err.message || 'Gagal terhubung ke ModelService.ListModels.'),
        504
      )
    }
  }

  /**
   * Determine the best default model from an available models list
   */
  static getBestDefaultModel(models: GeminiModelInfo[]): string {
    if (!models || models.length === 0) return DEFAULT_MODEL
    const flash = models.find(
      (m) =>
        m.id.includes('flash') &&
        !m.id.includes('lite') &&
        !m.id.includes('8b')
    )
    if (flash) return flash.id
    const anyFlash = models.find((m) => m.id.includes('flash'))
    if (anyFlash) return anyFlash.id
    return models[0].id
  }

  /**
   * Test API key validity instantly by querying ModelService.ListModels
   * Does not consume generation tokens.
   */
  static async validateApiKey(apiKey: string): Promise<ConnectionValidationResult> {
    const trimmedKey = apiKey.trim()
    const now = new Date().toISOString()

    if (!trimmedKey) {
      return {
        valid: false,
        errorMessage: 'API Key tidak boleh kosong.',
        testedAt: now,
      }
    }

    try {
      const models = await this.listModels(trimmedKey)
      const modelIds = models.map((m) => m.id)

      return {
        valid: true,
        models: modelIds.length > 0 ? modelIds : [DEFAULT_MODEL, 'gemini-1.5-flash'],
        availableModels: models,
        testedAt: now,
      }
    } catch (err: any) {
      let msg = err.message || 'Gagal terhubung ke Google Gemini API.'
      if (err.status === 400 || err.status === 403) {
        msg = 'API Key Gemini tidak valid atau tidak memiliki akses ke Google AI Studio.'
      } else if (err.status === 429) {
        msg = 'Batas kuota (Rate Limit 429) tercapai. Silakan coba lagi sebentar lagi.'
      } else if (err.isOfflineError || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        msg = 'Koneksi internet terputus (offline). Tidak dapat memvalidasi API Key.'
      }

      return {
        valid: false,
        errorMessage: msg,
        testedAt: now,
      }
    }
  }

  /**
   * Request Gemini to analyze Job Match against candidate CV.
   * Includes automatic recovery if the requested model is not found in v1beta.
   */
  static async analyzeJobMatch(options: {
    apiKey: string
    model?: string
    cvText: string
    job: JobDetails
  }): Promise<GeminiRawAnalysisResponse & { usedModel?: string }> {
    const apiKey = options.apiKey.trim()
    let model = (options.model || DEFAULT_MODEL).replace(/^models\//, '').trim() || DEFAULT_MODEL
    const { cvText, job } = options

    if (!apiKey) {
      throw new GeminiClientError('Gemini API Key belum dikonfigurasi. Kunjungi tab Pengaturan.', 401)
    }
    if (!cvText.trim()) {
      throw new GeminiClientError('Data CV kandidat belum tersedia. Pilih atau unggah CV terlebih dahulu di tab Profil CV.')
    }
    if (!job.title.trim() && !job.description.trim()) {
      throw new GeminiClientError('Informasi lowongan kerja masih kosong. Ekstrak halaman atau input secara manual.')
    }

    const userPrompt = this.buildAnalysisPrompt(cvText, job)

    try {
      const result = await this.executeGenerateContent(apiKey, model, userPrompt)
      return { ...result, usedModel: model }
    } catch (err: any) {
      // Check if error is "model not found" or "not supported for generateContent"
      const isNotFound =
        err instanceof GeminiClientError && err.isModelNotFoundError

      if (isNotFound) {
        console.warn(
          `[GeminiClient] Model "${model}" is not found or not supported for generateContent. Querying ModelService.ListModels for fallback...`
        )
        try {
          const availableModels = await this.listModels(apiKey)
          const fallbackModel = this.getBestDefaultModel(availableModels)

          if (fallbackModel && fallbackModel !== model) {
            console.info(`[GeminiClient] Retrying with available model: "${fallbackModel}"`)
            const retryResult = await this.executeGenerateContent(apiKey, fallbackModel, userPrompt)
            return { ...retryResult, usedModel: fallbackModel }
          }
        } catch {
          // If fallback fails, re-throw the original error
        }
      }

      throw err
    }
  }

  /**
   * Raw POST request to Gemini generateContent endpoint
   */
  private static async executeGenerateContent(
    apiKey: string,
    model: string,
    userPrompt: string
  ): Promise<GeminiRawAnalysisResponse> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new GeminiClientError(
        'Koneksi internet terputus (offline). Tidak dapat memanggil Gemini AI tanpa koneksi internet.',
        undefined,
        true
      )
    }

    const cleanModel = model.replace(/^models\//, '')
    const payload = {
      systemInstruction: {
        parts: [{ text: this.SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        topP: 0.95,
        responseMimeType: 'application/json',
      },
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent`

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      clearTimeout(timeoutId)

      if (!res.ok) {
        let errorMsg = `Gemini API Error: HTTP ${res.status}`
        try {
          const errData = await res.json()
          if (errData?.error?.message) {
            errorMsg = errData.error.message
          }
        } catch {
          // ignore
        }

        if (res.status === 429) {
          throw new GeminiClientError(
            'Batas kuota Gemini API (Rate Limit 429 / RESOURCE_EXHAUSTED) tercapai. Silakan tunggu 30-60 detik, beralih ke model lain di tab Pengaturan, atau gunakan Mode Demo.',
            429
          )
        }
        if (res.status === 400 || res.status === 403) {
          throw new GeminiClientError(`API Key tidak valid atau izin ditolak: ${errorMsg}`, res.status)
        }
        if (res.status >= 500) {
          throw new GeminiClientError(
            'Server Google Gemini mengalami gangguan sementara. Silakan coba beberapa saat lagi.',
            res.status
          )
        }

        throw new GeminiClientError(errorMsg, res.status)
      }

      const responseData = await res.json()
      const rawText = responseData?.candidates?.[0]?.content?.parts?.[0]?.text

      if (!rawText) {
        throw new GeminiClientError('Model Gemini tidak mengembalikan teks jawaban yang valid.')
      }

      return this.parseJsonResponse(rawText)
    } catch (err: any) {
      if (err instanceof GeminiClientError) {
        throw err
      }
      if (err.name === 'AbortError') {
        throw new GeminiClientError(
          'Permintaan ke Gemini API melebihi batas waktu (timeout). Silakan periksa koneksi internet Anda.',
          504
        )
      }
      const isOffline =
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        err?.name === 'TypeError' ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError')

      if (isOffline) {
        throw new GeminiClientError(
          'Koneksi internet terputus (offline). Tidak dapat terhubung ke Google Gemini AI.',
          undefined,
          true
        )
      }
      throw new GeminiClientError(err.message || 'Terjadi kesalahan saat memanggil Gemini API.')
    }
  }

  /**
   * Constructs prompt with strict context isolation XML tags
   */
  private static buildAnalysisPrompt(cvText: string, job: JobDetails): string {
    const safeCv = escapePromptXmlTags(cvText || '').trim()
    const safeTitle = escapePromptXmlTags(job.title || '').trim()
    const safeCompany = escapePromptXmlTags(job.company || '').trim()
    const safeLocation = escapePromptXmlTags(job.location || '').trim()
    const safeWorkplace = escapePromptXmlTags(job.workplaceType || '').trim()
    const safeDesc = escapePromptXmlTags(job.description || '').trim()
    const safeReq = escapePromptXmlTags(job.requirements || '').trim()

    return `Evaluasi kesesuaian antara kandidat dan lowongan berikut sesuai aturan anti-halusinasi:

<candidate_cv>
${safeCv}
</candidate_cv>

<job_posting>
Judul Posisi: ${safeTitle || 'Tidak ditentukan'}
Nama Perusahaan: ${safeCompany || 'Tidak ditentukan'}
Lokasi: ${safeLocation || 'Tidak ditentukan'}
Model Kerja: ${safeWorkplace || 'Tidak ditentukan'}

Deskripsi Lowongan:
${safeDesc || 'Tidak ada deskripsi'}

Persyaratan & Kualifikasi:
${safeReq || 'Lihat deskripsi pekerjaan'}
</job_posting>

Berikan hasil evaluasi lengkap dalam format JSON yang valid.`
  }

  /**
   * Safely parse JSON from raw text response, cleaning any code block wrappers and preambles
   */
  public static parseJsonResponse(rawText: string): GeminiRawAnalysisResponse {
    let cleaned = (rawText || '').trim()

    // Extract content from markdown code fences if present
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
    if (fenceMatch) {
      cleaned = fenceMatch[1].trim()
    } else {
      // If no fence, isolate outermost JSON object bounds { ... }
      const firstBrace = cleaned.indexOf('{')
      const lastBrace = cleaned.lastIndexOf('}')
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        cleaned = cleaned.substring(firstBrace, lastBrace + 1).trim()
      }
    }

    try {
      const parsed = JSON.parse(cleaned)

      // Normalize fields if needed
      return {
        relevance_score:
          typeof parsed.relevance_score === 'number'
            ? Math.round(parsed.relevance_score)
            : 50,
        match_level: ['High', 'Moderate', 'Low'].includes(parsed.match_level)
          ? parsed.match_level
          : parsed.relevance_score >= 75
            ? 'High'
            : parsed.relevance_score >= 50
              ? 'Moderate'
              : 'Low',
        match_summary: parsed.match_summary || 'Evaluasi kecocokan kandidat dengan lowongan.',
        matched_skills: Array.isArray(parsed.matched_skills) ? parsed.matched_skills : [],
        missing_skills: Array.isArray(parsed.missing_skills) ? parsed.missing_skills : [],
        interview_highlights: Array.isArray(parsed.interview_highlights)
          ? parsed.interview_highlights
          : [],
      }
    } catch (parseError: any) {
      throw new GeminiClientError(`Gagal mem-parsing output JSON dari model: ${parseError.message}`)
    }
  }

  /**
   * High-fidelity Mock Analysis for Demo Mode & Offline Testing
   */
  static generateMockAnalysis(job: JobDetails, cvText: string): GeminiRawAnalysisResponse {
    const cvLower = cvText.toLowerCase()
    const jobTitle = job.title || 'Software Engineer'
    const company = job.company || 'Tech Company'

    const possibleSkills = [
      {
        name: 'Vue 3',
        match: cvLower.includes('vue'),
        snippet: 'Pengalaman dalam arsitektur Vue 3 & Composition API',
      },
      {
        name: 'TypeScript',
        match: cvLower.includes('typescript'),
        snippet: 'Pengembangan kode type-safe dengan TypeScript',
      },
      {
        name: 'Tailwind CSS',
        match: cvLower.includes('tailwind'),
        snippet: 'Desain UI modern & responsif dengan Tailwind CSS',
      },
      {
        name: 'Vite & Vitest',
        match: cvLower.includes('vite'),
        snippet: 'Setup build pipeline dan automated testing',
      },
      {
        name: 'REST API',
        match: cvLower.includes('rest') || cvLower.includes('api'),
        snippet: 'Integrasi layanan backend RESTful APIs',
      },
    ]

    const matched = possibleSkills
      .filter((s) => s.match)
      .map((s) => ({
        skill: s.name,
        cv_evidence: s.snippet,
      }))

    if (matched.length === 0) {
      matched.push({
        skill: 'Software Development Foundation',
        cv_evidence: 'Memiliki riwayat pengalaman di industri teknologi.',
      })
    }

    const missing = [
      {
        requirement: 'Pengalaman integrasi Cloud Native Architecture skala besar',
        importance: 'Preferred' as const,
        recommendation:
          'Jelaskan pemahaman konseptual dan pengalaman deployment CI/CD yang relevan sebagai transferable skill.',
      },
      {
        requirement: 'Sertifikasi Keahlian Khusus Industri Terkait',
        importance: 'Preferred' as const,
        recommendation:
          'Tunjukkan portfolio proyek nyata yang mendemonstrasikan kompetensi praktis tanpa sertifikasi formal.',
      },
    ]

    const score = matched.length >= 3 ? 85 : matched.length >= 2 ? 72 : 55
    const matchLevel = score >= 75 ? 'High' : score >= 50 ? 'Moderate' : 'Low'

    return {
      relevance_score: score,
      match_level: matchLevel,
      match_summary: `Profil Anda memiliki kecocokan ${matchLevel.toLowerCase()} dengan posisi ${jobTitle} di ${company}. Keahlian utama Anda selaras dengan kebutuhan peran ini, dengan beberapa kualifikasi sekunder yang dapat diantisipasi saat wawancara.`,
      matched_skills: matched,
      missing_skills: missing,
      interview_highlights: [
        `Rekam jejak kepemimpinan arsitektur frontend dan pengembangan modular pada proyek sebelumnya.`,
        `Keahlian mendalam dalam teknologi utama (${matched.map((m) => m.skill).slice(0, 3).join(', ')}).`,
        `Komitmen tinggi pada kualitas pengujian otomatis dan performa aplikasi.`,
      ],
    }
  }

  /**
   * Helper to detect platform from vacancy URL
   */
  static detectPlatformFromUrl(url: string): 'linkedin' | 'glints' | 'jobstreet' | 'indeed' | 'instagram' | 'custom' {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'custom'
      const host = parsed.hostname.toLowerCase()
      if (/(^|\.)linkedin\.com$/i.test(host)) return 'linkedin'
      if (/(^|\.)glints\.com$/i.test(host)) return 'glints'
      if (
        /(^|\.)(?:jobstreet|jobsdb)\.(?:co\.id|com|com\.sg|com\.my|com\.ph|com\.hk)$/i.test(host) ||
        /(^|\.)seek\.(?:com\.au|co\.nz)$/i.test(host)
      ) {
        return 'jobstreet'
      }
      if (/(^|\.)indeed\.com$/i.test(host)) return 'indeed'
      if (/(^|\.)instagram\.com$/i.test(host)) return 'instagram'
    } catch {
      // Invalid URL
    }
    return 'custom'
  }

  /**
   * AI-Powered Job Vacancy Extraction using Gemini
   * Extracts clean structured job details from raw webpage text and optional poster images.
   */
  static async extractJobWithAI(options: {
    apiKey: string
    model?: string
    pageText: string
    url: string
    pageTitle?: string
    images?: Array<{ data: string; mimeType?: string }>
    forceDemo?: boolean
  }): Promise<JobDetails> {
    if (options.forceDemo || !options.apiKey?.trim()) {
      return this.generateMockJobExtraction(options.pageText, options.url, options.pageTitle)
    }

    const apiKey = options.apiKey.trim()
    let model = (options.model || DEFAULT_MODEL).replace(/^models\//, '').trim() || DEFAULT_MODEL

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new GeminiClientError(
        'Koneksi internet terputus (offline). Tidak dapat memanggil Gemini AI tanpa koneksi internet.',
        undefined,
        true
      )
    }

    const hasImages = !!(options.images && options.images.length > 0)
    if ((!options.pageText || options.pageText.trim().length < 30) && !hasImages) {
      throw new GeminiClientError('Teks halaman web atau poster gambar tidak tersedia untuk dianalisis oleh AI.')
    }

    const safeUrl = escapePromptXmlTags(options.url || '').trim()
    const safePageTitle = escapePromptXmlTags(options.pageTitle || '').trim()
    const safePageText = escapePromptXmlTags(options.pageText || '').trim()

    let userPrompt = `<webpage_url>${safeUrl}</webpage_url>\n<webpage_title>${safePageTitle}</webpage_title>\n<webpage_content>\n${safePageText}\n</webpage_content>`
    if (hasImages) {
      userPrompt += '\n\nPeriksa juga gambar poster lowongan kerja yang dilampirkan. Ekstrak seluruh informasi lowongan kerja termasuk rincian yang ada di dalam gambar poster (posisi, perusahaan, tanggung jawab/responsibilities, kualifikasi/requirements, lokasi, dan email perekrut).'
    }

    const contentParts: any[] = []
    if (hasImages && options.images) {
      for (const img of options.images) {
        if (img.data) {
          const rawBase64 = img.data.replace(/^data:[^;]+;base64,/, '').trim()
          if (rawBase64) {
            contentParts.push({
              inlineData: {
                mimeType: img.mimeType || 'image/jpeg',
                data: rawBase64,
              },
            })
          }
        }
      }
    }
    contentParts.push({ text: userPrompt })

    const payload = {
      systemInstruction: {
        parts: [{ text: this.SYSTEM_PROMPT_JOB_EXTRACTION }],
      },
      contents: [
        {
          role: 'user',
          parts: contentParts,
        },
      ],
      generationConfig: {
        temperature: 0.1,
        topP: 0.95,
        responseMimeType: 'application/json',
      },
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      clearTimeout(timeoutId)

      if (!res.ok) {
        let errorMsg = `Gemini API Error: HTTP ${res.status}`
        try {
          const errData = await res.json()
          if (errData?.error?.message) {
            errorMsg = errData.error.message
          }
        } catch {
          // ignore
        }
        if (res.status === 429) {
          throw new GeminiClientError('Batas kuota Gemini API (Rate Limit 429) tercapai. Silakan coba lagi sebentar lagi.', 429)
        }
        throw new GeminiClientError(errorMsg, res.status)
      }

      const data = await res.json()
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text
      if (!text) {
        throw new GeminiClientError('Model Gemini tidak mengembalikan respons teks.')
      }

      let cleaned = text.trim()
      if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      }
      const firstBrace = cleaned.indexOf('{')
      const lastBrace = cleaned.lastIndexOf('}')
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        cleaned = cleaned.substring(firstBrace, lastBrace + 1).trim()
      }

      const parsed = JSON.parse(cleaned)

      return {
        id: `job_ai_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        url: options.url,
        title: parsed.title?.trim() || options.pageTitle || 'Posisi Lowongan',
        company: parsed.company?.trim() || 'Perusahaan',
        location: parsed.location?.trim() || 'Lokasi tidak tertera',
        workplaceType: ['Remote', 'Hybrid', 'On-site', 'Unspecified'].includes(parsed.workplaceType)
          ? parsed.workplaceType
          : 'Unspecified',
        description: parsed.description?.trim() || 'Deskripsi tidak tertera',
        requirements: parsed.requirements?.trim() || '',
        recruiterEmail: parsed.recruiterEmail?.trim() || '',
        platform: this.detectPlatformFromUrl(options.url),
        extractedAt: new Date().toISOString(),
        rawPageText: options.pageText,
        extractionMethod: 'ai',
      }
    } catch (err: any) {
      if (err instanceof GeminiClientError) throw err
      const isTimeout = err.name === 'AbortError'
      throw new GeminiClientError(
        isTimeout
          ? 'Waktu koneksi habis (timeout) saat memanggil Gemini AI untuk ekstraksi halaman.'
          : (err.message || 'Gagal mengekstrak lowongan dengan Gemini AI.')
      )
    }
  }

  /**
   * Mock job extraction for Demo Mode and offline testing
   */
  static generateMockJobExtraction(pageText: string, url: string, pageTitle?: string): JobDetails {
    const lines = pageText.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
    let title = pageTitle ? pageTitle.split(/[-|–]/)[0].trim() : 'Software Engineer'
    let company = 'Perusahaan'
    let location = 'Indonesia'
    let workplaceType: import('@/types/job').WorkplaceType = 'Hybrid'
    let description = pageText.slice(0, 500) || 'Deskripsi pekerjaan diekstrak melalui simulasi AI.'
    let requirements = 'Kualifikasi dan keahlian yang relevan dengan posisi kerja.'
    let recruiterEmail = ''

    if (url.includes('instagram.com')) {
      // Instagram caption pattern matching in demo mode
      const lookingMatch = pageText.match(/looking for (?:a|an)?\s*([A-Za-z0-9\s/&–-]{3,40}?)(?:\s+to join|\s+in|\.|\!|\n)/i)
      if (lookingMatch && lookingMatch[1]) {
        title = lookingMatch[1].trim()
      }
      const ptMatch = pageText.match(/(PT\s+[A-Za-z0-9\s.,&]+?)(?:\s+(?:is|sedang|membuka|looking|\n))/i)
      if (ptMatch && ptMatch[1]) {
        company = ptMatch[1].trim()
      }
      if (/surabaya/i.test(pageText)) location = 'Surabaya'
      else if (/jakarta/i.test(pageText)) location = 'Jakarta'
      else if (/bandung/i.test(pageText)) location = 'Bandung'

      if (/hybrid/i.test(pageText)) workplaceType = 'Hybrid'
      else if (/remote/i.test(pageText)) workplaceType = 'Remote'
      else if (/on-site|onsite|wfo/i.test(pageText)) workplaceType = 'On-site'

      const emailMatch = pageText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)
      if (emailMatch) recruiterEmail = emailMatch[0]

      description = `Ringkasan Lowongan Instagram: ${pageText.slice(0, 400).trim()}\n\n(Catatan Demo: Untuk membaca rincian tanggung jawab dan syarat lengkap langsung dari poster gambar, masukkan Gemini API Key di tab Pengaturan).`
      requirements = 'Requirements dan kualifikasi lengkap tercantum di poster gambar Instagram.'
    } else {
      for (const line of lines.slice(0, 10)) {
        if (/engineer|developer|manager|specialist|analyst|designer|architect|lead/i.test(line) && line.length < 50) {
          title = line
          break
        }
      }

      for (const line of lines.slice(0, 15)) {
        if (/PT\s+[A-Z]|Inc|Corp|Ltd|Technologies|Solutions|Asia/i.test(line) && line.length < 50) {
          company = line
          break
        }
      }
    }

    return {
      id: `job_mock_${Date.now()}`,
      url,
      title,
      company,
      location,
      workplaceType,
      description,
      requirements,
      recruiterEmail,
      platform: this.detectPlatformFromUrl(url),
      extractedAt: new Date().toISOString(),
      rawPageText: pageText,
      extractionMethod: 'ai',
    }
  }
}
