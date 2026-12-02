/**
 * SGC Billing & Bleaching — AI Handwritten Note & Challan Scanner
 * Uses Google Gemini Multimodal Vision to convert physical handwritten notebook
 * pages and textile mill delivery slips into structured billing items.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

const FALLBACK_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.6-flash',
  'gemini-3.8-flash'
];

/**
 * Retrieves the Gemini API key from environment or .env files.
 */
function getGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;

  const homeDir = os.homedir();
  const candidates = [
    path.join(__dirname, '.env'),
    path.join(homeDir, 'jarvis-core', '.env'),
    path.resolve(__dirname, '..', 'jarvis-core', '.env'),
    process.env.HOME ? path.join(process.env.HOME, 'jarvis-core', '.env') : null,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'jarvis-core', '.env') : null
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        const parsed = dotenv.parse(fs.readFileSync(c, 'utf8'));
        if (parsed.GEMINI_API_KEY) return parsed.GEMINI_API_KEY;
      } catch (_) {}
    }
  }
  return null;
}

/**
 * Scans a handwritten bill image using Gemini Vision API.
 * 
 * @param {Object} params
 * @param {string} [params.filePath] - Absolute path to image file.
 * @param {string} [params.base64Data] - Raw base64 string without data prefix.
 * @param {string} [params.mimeType] - MIME type, e.g. 'image/jpeg', 'image/png'.
 * @param {Array} [params.knownCustomers] - Array of { name, gst } from database.
 * @param {string} [params.companyName] - e.g. 'Sri Ganapathi Colours'
 * @returns {Promise<Object>}
 */
async function scanHandwrittenBillImage({
  filePath,
  base64Data,
  mimeType = 'image/jpeg',
  knownCustomers = [],
  companyName = 'Sri Ganapathi Colours'
}) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return {
      success: false,
      error: 'GEMINI_API_KEY not found in environment or jarvis-core/.env'
    };
  }

  // Read base64 from file if filePath provided
  let b64 = base64Data;
  let mime = mimeType;

  if (filePath && fs.existsSync(filePath)) {
    try {
      const buffer = fs.readFileSync(filePath);
      b64 = buffer.toString('base64');
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.png') mime = 'image/png';
      else if (ext === '.webp') mime = 'image/webp';
      else mime = 'image/jpeg';
    } catch (readErr) {
      return { success: false, error: `Failed to read image file: ${readErr.message}` };
    }
  }

  if (!b64) {
    return { success: false, error: 'No image data provided for scanning.' };
  }

  // Strip potential data URL prefix
  if (b64.includes(';base64,')) {
    const parts = b64.split(';base64,');
    if (parts[0].includes('image/')) {
      mime = parts[0].replace('data:', '');
    }
    b64 = parts[1];
  }

  const customerNames = knownCustomers.map(c => c.name || c).filter(Boolean);

  const prompt = `
You are an expert OCR, handwriting transcription, and auditing assistant for ${companyName} (Yarn Dyeing & Bleaching Unit, Karur, Tamil Nadu).
You are inspecting a photo of a physical handwritten notebook page, diary entry, or mill delivery challan slip.
Your job is to read the handwritten notes and extract the billing information accurately into structured JSON.

Known Regular Customers (match party name to one of these if closely resembling):
${customerNames.length > 0 ? customerNames.join(', ') : 'Rameshwari Fabrics, Nandhi Fabrics, SRI ASHWINI INTERNATIONAL, Metro Fabrics'}

Common Yarn Counts:
10s, 2/20s, 2/10s, 6s, 2/17s, 20s, 30s, 2/40s, 2/30s, 40s

Common Shades / Varieties:
Orange, Red, Navy Blue, L.blue, L.green, D.green, D.blue, Yellow, Yarn punch, 10s baby grey, Boil kora, Grey, Kora, Charcoal, etc.

Slip / Note Columns typically represent:
1. Delivery Challan Number (delNo) (e.g. 740, 827, 842, 845)
2. PO Number (poNo) (e.g. 4010, amna, bathmi, charcoler, 013)
3. Variety / Shade / Colour name (e.g. 'navy', 'yarn punch', 'L.blue')
4. Count (e.g. '2/20s', '10s', '6s')
5. Kattu (number of bundles/packs, e.g. 20, 10, 100, 8)
6. Kazhi (loose skeins, e.g. 0, 5, 10, 12, '-' or blank)
7. Rate (price per kattu/kg, e.g. 400, 450, 525, 90, 960, 1150)
8. Line Amount (if written)

Extraction Rules:
1. Customer: Extract the customer or mill name. Match to Known Customers if handwriting is slightly abbreviated.
2. Date: Extract the date if written (format YYYY-MM-DD). If year is 2 digits (e.g. 26), use 2026. If date is not found or ambiguous, leave empty string "".
3. Bill / Challan No: Extract bill or challan number if written at the top.
4. Items: Extract EVERY line item in the slip.
   - delNo: Delivery Challan number
   - poNo: PO number
   - variety: Variety or colour description
   - count: Clean standard yarn count (e.g. "2/20s", "10s", "6s", "2/10s")
   - kattu: Numeric bundle count as string (e.g. "10", "1")
   - kazhi: Loose skeins as string (e.g. "0", "5", "10", or "0" if empty/hyphen)
   - rate: Numeric unit rate as string (e.g. "450", "90", "1150")
   - amount: Line amount as string if clearly written, or empty string ""
5. Return ONLY a single valid JSON object with NO markdown fences, matching this schema:
{
  "customer": "Exact matched or read customer name",
  "partyGst": "GST number if written or known",
  "date": "YYYY-MM-DD or empty string",
  "billNo": "string or null",
  "items": [
    {
      "delNo": "string",
      "poNo": "string",
      "variety": "string",
      "count": "string",
      "kattu": "string",
      "kazhi": "string",
      "rate": "string",
      "amount": "string"
    }
  ],
  "rawNotes": "Brief 1-line note of what was detected"
}
`;

  const payload = {
    contents: [
      {
        parts: [
          {
            inline_data: {
              mime_type: mime,
              data: b64
            }
          },
          {
            text: prompt
          }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1
    }
  };

  let lastError = null;
  for (const modelName of FALLBACK_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.warn(`[AI-Scanner] Model ${modelName} returned HTTP ${response.status}: ${errorText.slice(0, 150)}`);
        lastError = new Error(`HTTP ${response.status} from ${modelName}`);

        // If rate limit or server high load, pause briefly before next model
        if (response.status === 503 || response.status === 429) {
          await new Promise(r => setTimeout(r, 1200));
        }
        continue; // Try fallback model
      }

      const resData = await response.json();
      const candidate = resData?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!candidate) {
        throw new Error('Empty response content from Gemini Vision API');
      }

      // Parse JSON from candidate
      let parsed = null;
      try {
        let clean = candidate.trim();
        clean = clean.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
        parsed = JSON.parse(clean);
      } catch (parseErr) {
        // Try regex match
        const m = candidate.match(/\{[\s\S]*\}/);
        if (m) {
          parsed = JSON.parse(m[0]);
        } else {
          throw new Error(`Failed to parse JSON response: ${parseErr.message}`);
        }
      }

      // Customer matching against known customer list
      if (parsed.customer && knownCustomers.length > 0) {
        const query = parsed.customer.toLowerCase().trim();
        const found = knownCustomers.find(c => {
          const cName = (c.name || '').toLowerCase().trim();
          return cName === query || cName.includes(query) || query.includes(cName);
        });
        if (found) {
          parsed.customer = found.name;
          if (found.gst && !parsed.partyGst) {
            parsed.partyGst = found.gst;
          }
        }
      }

      return {
        success: true,
        modelUsed: modelName,
        billData: parsed
      };

    } catch (err) {
      console.warn(`[AI-Scanner] Error calling ${modelName}:`, err.message);
      lastError = err;
      // Brief pause if aborted or network timeout before switching models
      await new Promise(r => setTimeout(r, 800));
    }
  }

  let friendlyMsg = lastError ? lastError.message : 'All Gemini Vision models failed.';
  if (friendlyMsg.includes('503')) {
    friendlyMsg = 'Google AI Vision server-la temporary traffic spike (HTTP 503). Oru 10 seconds wait panni thirumba "Scanning Note" click pannunga maplaa!';
  } else if (friendlyMsg.includes('429')) {
    friendlyMsg = 'Google AI request rate limit hit (HTTP 429). Konjam seconds gap vittu thirumba scan pannunga maplaa!';
  }

  return {
    success: false,
    error: friendlyMsg
  };
}

module.exports = {
  scanHandwrittenBillImage,
  getGeminiApiKey
};
