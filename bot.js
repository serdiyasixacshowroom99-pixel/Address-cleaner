// ============================================================
//  SERDIYA ADDRESS BOT v10.8 — MASTER (AUTO-SAVE)
//  Flow: Address → Regex clean → (AI sirf mushkil pe) → Validate
//        → India Post pincode check → SEEDHA Google Sheet
//  Telegram jawab SIRF: PPD ya phone/pincode/COD missing
//  Stack: Node.js + Telegraf + ChatGPT + Google Sheets + MongoDB + Render
// ============================================================

const { Telegraf } = require("telegraf");
const { google } = require("googleapis");
const express = require("express");
const { MongoClient } = require("mongodb");
const zlib = require("zlib"); // .xlsx (ZIP) kholne ke liye — Node ka apna, koi nayi library nahi

// ---------------- ENV VARIABLES (Render me set karo) ----------------
const BOT_TOKEN = process.env.BOT_TOKEN;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY; // ChatGPT — ekmatra AI
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini"; // sasta + fast (full power chahiye to Render me "gpt-4o" set karo)
const SHEET_ID = process.env.SHEET_ID;
const SHEET_TAB = process.env.SHEET_TAB || "Sheet1";
const GOOGLE_SERVICE_ACCOUNT_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const GOOGLE_PRIVATE_KEY = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
const MONGO_URI = process.env.MONGO_URI || ""; // SerdiyaMarginDB (learning ke liye)

// 🔒 ADMIN — SIRF in logo ke message padhe jayenge, baaki sabko ANDEKHA kar diya jayega.
//    Render me ADMIN_IDS set karo, comma se alag: "123456789,987654321"
//    Apna ID jaanne ke liye bot ko /id bhejo.
//    KHALI chhoda to purana wala behaviour — sabke message chalenge.
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function isAdmin(ctx) {
  if (ADMIN_IDS.length === 0) return true; // ADMIN_IDS set hi nahi — sabko chalne do
  const id = String(ctx.from?.id || "");
  return ADMIN_IDS.includes(id);
}

const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: 300000 }); // 5 min (AI chain ke liye)

// (v7.0: koi pending/buttons nahi — address seedha Sheet me jata hai)

// ============================================================
//  🧠 SELF-LEARNING — aapke edits se seekhta hai (MongoDB me yaad)
//  Har "galat piece → sahi piece" ki rule ban jati hai.
//  Agli baar wahi galti aane pe bot KHUD sudhar deta hai.
// ============================================================
let learnCol = null;
const learnCache = new Map(); // wrong(lowercase) → { right, count }

async function initLearning() {
  if (!MONGO_URI) {
    console.log("🧠 Learning OFF (MONGO_URI set nahi hai)");
    return;
  }
  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    learnCol = client.db("SerdiyaMarginDB").collection("addressLearning");
    const all = await learnCol.find({}).toArray();
    for (const r of all) learnCache.set(r.wrong, { right: r.right, count: r.count || 1 });
    await cleanBadLearning(); // purani galat seekh (number/line wali) turant mitao
    console.log(`🧠 Learning ON — ${learnCache.size} safe rules yaad hai`);
  } catch (e) {
    console.log("🧠 Learning connect fail:", e.message);
  }
}

// Ye cheezein KABHI seekho mat — har address me alag hoti hai (galat seekh se bachne ke liye)
function isUnsafeToLearn(text) {
  const t = text.trim();
  if (/\d/.test(t)) return true;                      // koi bhi number (phone/pin/COD/weight/house no)
  if (/^COD/i.test(t)) return true;
  if (/\bg$/i.test(t)) return true;                    // weight
  if (/(chain|bali|anguthi|rakhdi|ring|payal|jhumka|kada|locket|set|combo|galachen)/i.test(t)) return true; // product
  if (/^(from|form|forum|frm|fram|👤|📦)/i.test(t)) return true;
  return false;
}

// Do word spelling-fix jaisa hai? (bahut alag na ho) — lev2-cap se azaad, apna hisaab
function isSpellingFix(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  if (a === b) return false;
  if (Math.abs(a.length - b.length) > 2) return false; // length bahut alag = alag shabd
  // Character overlap: kam se kam 60% common letters ho
  const setA = new Set(a), common = [...b].filter((c) => setA.has(c)).length;
  const ratio = common / Math.max(a.length, b.length);
  if (ratio < 0.6) return false; // "barmer" vs "delhi" = bahut kam overlap = alag shabd
  // Pehla akshar same ho (spelling-fix me shuruaat aksar same rehti hai)
  if (a[0] !== b[0]) return false;
  return true;
}

// Ek naya WORD-sudhaar seekho (sirf spelling: "jumki" → "Jhumki") — line nahi, sirf shabd
async function learnCorrection(wrongWord, rightWord) {
  const w = wrongWord.trim().toLowerCase();
  const r = rightWord.trim();
  if (!w || !r) return;
  if (/\s/.test(w) || /\s/.test(r)) return;            // sirf SINGLE word
  if (!/^[a-z]{4,20}$/i.test(w) || !/^[a-z]{4,20}$/i.test(r)) return; // sirf alphabet
  if (w === r.toLowerCase()) return;
  if (!isSpellingFix(w, r)) return;                    // bahut alag shabd = seekho mat
  const prev = learnCache.get(w);
  const count = (prev?.count || 0) + 1;
  learnCache.set(w, { right: r, count });
  if (learnCol) {
    try {
      await learnCol.updateOne({ wrong: w }, { $set: { wrong: w, right: r, count }, $currentDate: { updatedAt: true } }, { upsert: true });
    } catch (e) {
      console.log("Learning save fail:", e.message);
    }
  }
}

// Seekhe hue WORD-sudhaar cleaned address pe LAGAO — har line ke ANDAR word-by-word
function applyLearning(cleanedText) {
  if (!learnCache.size) return { text: cleanedText, applied: [] };
  const applied = [];
  const out = cleanedText.split("\n").map((line) => {
    if (isUnsafeToLearn(line)) return line; // number/COD/product/weight wali line ko haath mat lagao
    // Har word alag se dekho, sirf poora word match ho to badlo
    return line.replace(/[A-Za-z]{4,20}/g, (word) => {
      const hit = learnCache.get(word.toLowerCase());
      if (hit && hit.right.toLowerCase() !== word.toLowerCase()) {
        applied.push(`"${word}" → "${hit.right}"`);
        return hit.right;
      }
      return word;
    });
  });
  return { text: out.join("\n"), applied };
}

// Aap edit karo → SIRF single-word spelling-sudhaar seekho (poori line kabhi nahi)
async function learnFromEdit(botVersion, userVersion) {
  const learned = [];
  const botLines = botVersion.split("\n").map((l) => l.trim()).filter(Boolean);
  const userLines = userVersion.split("\n").map((l) => l.trim()).filter(Boolean);
  // Sirf un lines ko dekho jo dono me hai aur SIRF ek word ka farak ho (safe)
  // Line-position pe bharosa nahi — har bot-line ke liye sabse milti-julti user-line dhundo
  for (const bl of botLines) {
    if (isUnsafeToLearn(bl)) continue;
    const bWords = bl.split(/\s+/);
    let best = null, bestDiff = 999;
    for (const ul of userLines) {
      if (isUnsafeToLearn(ul)) continue;
      const uWords = ul.split(/\s+/);
      if (uWords.length !== bWords.length) continue;   // same structure hi (word count same)
      let diffs = 0, diffPair = null;
      for (let i = 0; i < bWords.length; i++) {
        if (bWords[i].toLowerCase() !== uWords[i].toLowerCase()) { diffs++; diffPair = [bWords[i], uWords[i]]; }
      }
      if (diffs === 1 && diffs < bestDiff) { bestDiff = diffs; best = diffPair; }
    }
    if (best) {
      await learnCorrection(best[0], best[1]);
      // learnCorrection khud safety check karta hai; sirf tab dikhao jab wo waqai save hua
      const w = best[0].trim().toLowerCase();
      if (learnCache.get(w)?.right === best[1].trim()) learned.push(`"${best[0]}" → "${best[1]}"`);
    }
  }
  return learned;
}

// PURANI GALAT SEEKH MITAO (jaise "1chain"→"341001") — number/junk wali entries hatao
async function cleanBadLearning() {
  let removed = 0;
  for (const [w, v] of [...learnCache.entries()]) {
    const bad = /\d/.test(w) || /\d/.test(v.right) || /\s/.test(w) || /\s/.test(v.right) ||
      !/^[a-z]{4,20}$/i.test(w) || !/^[a-z]{4,20}$/i.test(v.right) || !isSpellingFix(w, v.right);
    if (bad) {
      learnCache.delete(w);
      removed++;
      if (learnCol) { try { await learnCol.deleteOne({ wrong: w }); } catch {} }
    }
  }
  if (removed) console.log(`🧹 ${removed} galat seekh mitayi`);
  return removed;
}

// ---------------- RATE-LIMIT HELPERS (429 fix) ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Telegram 429 aaye to retry_after wait karke dobara try karo (crash nahi)
async function tgRetry(fn, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      const is429 = e?.response?.error_code === 429;
      const wait = e?.response?.parameters?.retry_after || 5;
      if (is429 && i < tries - 1) {
        console.log(`Telegram 429 — ${wait}s wait karke retry...`);
        await sleep(wait * 1000 + 500);
      } else throw e;
    }
  }
}

// ============================================================
//  1) GEMINI PARSING — strict 9-line fixed format
// ============================================================
const GEMINI_PROMPT = `Tum ek EXPERT Indian shipping-address specialist ho — bilkul ChatGPT jaise samajhdar. Address ko SAMJHO aur professional courier-label format me RESTRUCTURE karo. Output me SIRF cleaned address lines, kuch aur nahi.

TUMHARI POWER:
- Labels STANDARD karo: Village:/Post Office:/Tehsil:/District:/State — "(v)" = Village, "(nel)" ya "PO" = Post Office, "(D)" ya "Dit"/"Dist" = District.
- Address ko sahi ORDER me jamao: ghar/gali → area → village → post office → tehsil → district → state → pincode → COD → weight.
- 🚨 District / State / Post Office / Tehsil / Village KABHI KHUD SE MAT JODO. Sirf wahi likho jo RAW me pehle se likha hai. Raw me district nahi likha to District ki line MAT BANAO — chhod do. Pincode dekh kar district ka ANDAZA lagana BILKUL MANA hai.
- Raw ki HAR address line output me honi chahiye. Dukan/office/landmark ka naam ("Pushpak Courier Office", "Bharat Petrol Pump") KABHI mat hatao.
- "B.O" / "S.O" / "H.O" (Branch/Sub/Head Office) India Post ka asli hissa hai — "Arniyali B.O", "Dhorimanna S.O" me se ye KABHI mat hatao, jaisa likha hai waisa rakho.
- Jagah ke naam ki spelling sudhar sakte ho (Yazaari Bhongiri → Yadadri Bhuvanagiri) — LEKIN aadmi ka NAAM aur saare NUMBERS kabhi mat badlo.
- KOI BHI bhasha (Hindi/Marathi/Telugu/kuch bhi) → PURA Roman Hinglish. Ek bhi regional akshar nahi.

HATA DO: product lines (Chain/Bali/Anguthi/AGUTHI/BHALI/Rakhdi/Ring/Kada/Galachen + typos), "From ..." lines, baat-cheet ("Hum dalna bhai"), footer (👤 ID / 📦 शिपिंग / ORD #), akela "pin"/"code" label words, akela chhota number (20, 22 = size).
🚨 SENDER/AGENT ka naam ("From X" line ya footer 👤 wala — Devanagari ya Roman kisi bhi script me ho) KABHI bhi landmark nahi banega. "Near <sender ka naam>" jaisa fake landmark MAT BANAO — sender ka naam poori tarah HATA do, address me kahi bhi mat likho, kisi bhi roop me nahi.
Weight/COD/pincode jaisa koi bhi NUMBER agar raw me kahi bhi na mile to KHUD SE mat banao — us line ko chhod do.
RESELLER KA NOTE/COMMENT bhi HATA DO: "रिसेलर ने एड्रेस सुधारा", "address change", "sahi address", "dubara bheja", "update address", "correction" jaisi lines address ka hissa NAHI hai — inhe poori tarah chhod do.
SENDER KA NAAM: "Udaram Siyag", "Ramaram Serdiy", "Laxman Siyag", "Bhomaram", "Dharmi", "Ghanshyam" jaise BHEJNE WALE ka naam address me akela likha ho (bina From ke bhi) to PURA HATA do — ye customer ka address NAHI hai. Use "Near X" landmark KABHI mat banao. "Near" sirf tab likho jab raw me khud "near/ke pass/paas/samne" likha ho — khud se KABHI mat jodo.

FORMAT: Name → Phone(s) alag lines → Address (structured) → State → Pincode → COD (math waise hi, Payment/Pement/Pay/Cash = COD) → Weight ("80g") aakhri.
Numbers (phone/pincode/COD/weight) EXACT copy — weight raw me na ho to KHUD KABHI mat banao (50g apne aap mat likho). Bhejne wale ka naam ("From ..." ya 👤 wala) address me KISI BHI roop me mat aane do — "Near <sender>" jaisa landmark bhi NAHI. Product ka naam (Jhumki/Jumki/Chain) kabhi Village/City mat banao. Missing field ki line PURI TARAH chhod do — "Not Available", "N/A", "District: -" jaisi placeholder line KABHI mat likho. PPD likha ho to sirf "PPD" aakhri line me rakho.

=== EXAMPLE 1 ===
INPUT:
Ashok
9307203119
Gomti Nagar
Lucknow 2lll 391 Viram Khand pin code number  Tahsil Sadar
Lucknow राम भवन चौराहा
226010
Cod 2800
Chain anguthi
80g
From.Ramaram Serdiy

OUTPUT:
Ashok
9307203119
391, Viram Khand
Ram Bhavan Chauraha
Gomti Nagar
Tehsil: Sadar
District: Lucknow
Uttar Pradesh
226010
COD 2800
80g

=== EXAMPLE 2 ===
INPUT:
KANUGU MALLESHAM.
9490557222
(v) Lakkaram
(nel) Choutuppal
(D) Yazaari Bhongiri-
Beside MRR GARDENS
508252
Cod 1800-100=1700
Chain
75g
From.Ramaram Serdiy

OUTPUT:
Kanugu Mallesham
9490557222
Village: Lakkaram
Beside MRR Gardens
Post Office: Choutuppal
District: Yadadri Bhuvanagiri
Telangana
508252
COD 1800-100=1700
75g

=== EXAMPLE 3 ===
INPUT:
विष्णु कुमार शर्मा
9828261505
घंटाघर के पास मेन मार्केट लक्ष्मणगढ़ जिला सीकर pin
332311
Cod 1800-100=1700
Chain
75g
From.Ramaram Serdiy

OUTPUT:
Vishnu Kumar Sharma
9828261505
Ghantaghar Ke Pass, Main Market
Laxmangarh
District: Sikar
Rajasthan
332311
COD 1800-100=1700
75g

=== EXAMPLE 4 (baat wali line → landmark) ===
INPUT:
Sonu Singh Rajput
9928163264
Post office Dedpura
Village Baniya ki ramghra
Dedpura school me mukesh ji narodiya pradhana adeyapak hai
Jila Biyawar
Pin cold 395013
Biti
Cod -1500-100=1400
75g

OUTPUT:
Sonu Singh Rajput
9928163264
Village: Baniya Ki Ramghara
Near Dedpura School (Mukesh Ji Narodiya, Pradhan Adhyapak)
Post Office: Dedpura
District: Beawar
Rajasthan
395013
COD 1500-100=1400
75g

EXTRA RULES:
- Lambi baat-jaisi line jo asal me LANDMARK batati hai ("...school me mukesh ji pradhan adhyapak hai") use HATAO mat — chhota sundar landmark banao: "Near Dedpura School (Mukesh Ji Narodiya, Pradhan Adhyapak)".
- Jila/जिला = District:. Sab kuch saaf Title Case me likho.
- Jagah ki spelling sudharna theek hai (Biyawar → Beawar), lekin aadmi ka naam aur numbers EXACT rakho.

DOHRAV (repeat) ka niyam:
- Agar shahar/gaon ka naam LABEL ke saath likha hai (PO:, Post Office:, Dist:, District:, Village:, Tehsil:) to har label ki line ALAG RAKHO — chahe naam ek jaisa ho. "PO: Sonipat" aur "Dist: Sonipat" DONO rehne do, aur street line ka "Sector 23 Sonipat" bhi waisa hi rakho.
- Sirf tab hatao jab BINA LABEL ke wahi shabd baar-baar aaye ("Sonipat, Sonipat, Sonipat" ya teen alag lines me sirf "Indore") — tab sirf EK rakho.

Ab neeche diye RAW ADDRESS ko EXACT isi tarah clean karo:

RAW ADDRESS:
`;

// MAIN AI: sirf ChatGPT (gpt-4o-mini) — fast, accurate, koi chain nahi
async function geminiParse(rawText) {
  if (!OPENAI_API_KEY) throw new Error("OPENAI_API_KEY set nahi hai");
  const prompt = GEMINI_PROMPT + rawText;
  let out = await callOpenAI(prompt);
  // HINGLISH DOUBLE-CHECK: Devanagari/regional akshar bache ho to ek baar aur sudharwao
  if (/[\u0900-\u0D7F]/.test(out)) {
    try {
      out = await callOpenAI(
        prompt +
          "\n\nDHYAN DO: Pichhle output me Devanagari/regional akshar reh gaye the. PURA output SIRF Roman (English) letters me Hinglish transliterate karke dobara do. Ek bhi Hindi akshar nahi:"
      );
    } catch (e) {
      console.log("Hinglish retry fail:", e.message);
    }
  }
  return out;
}

// ChatGPT gpt-4o-mini
async function callOpenAI(prompt) {
  for (let i = 0; i < 2; i++) {
    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 25000);
    let res;
    try {
      res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          temperature: 0,
          max_completion_tokens: 600,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(tmr);
    }
    if ((res.status === 429 || res.status >= 500) && i < 1) {
      console.log(`OpenAI ${res.status} — 4s wait karke retry...`);
      await sleep(4000);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenAI API error: ${res.status} ${body.substring(0, 200)}`);
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || "";
    if (!text.trim()) throw new Error("OpenAI se khali jawab aaya");
    return text.replace(/```/g, "").trim();
  }
  throw new Error("OpenAI 429: rate limit");
}

// 📷 Photo se address transcribe (ChatGPT vision)
async function visionTranscribe(imageUrl) {
  if (!OPENAI_API_KEY) throw new Error("OPENAI_API_KEY set nahi hai");
  const ctrl = new AbortController();
  const tmr = setTimeout(() => ctrl.abort(), 40000);
  let res;
  try {
    res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: 0,
        max_completion_tokens: 600,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Is photo me jo shipping address / order details likhe hai (naam, phone, address, pincode, COD, weight, PPD) unhe EXACT waise hi plain text me utaro, line by line. Kuch explain mat karo, sirf transcription do.",
              },
              { type: "image_url", image_url: { url: imageUrl } },
            ],
          },
        ],
      }),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(tmr);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Vision error: ${res.status} ${body.substring(0, 150)}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || "";
  if (!text.trim()) throw new Error("Photo se kuch nahi padha gaya");
  return text.replace(/```/g, "").trim();
}

// ============================================================
//  1B) REGEX FALLBACK PARSER — Gemini down ho to ye chalega
// ============================================================
// COD ke alag-alag naam jo resellers likhte hai (typos samet)
// 📤 SERDIYA KE JAANE-PEHCHANE SENDERS/RESELLERS — address me akele likhe ho to bhi hatenge
// (Render me SENDER_NAMES env se aur naam jod sakte ho, comma se alag karke)
const KNOWN_SENDERS = [
  "udaram siyag", "ramaram serdiy", "ramaram serdiya", "laxman siyag",
  "bhomaram saran", "dharmi bhandwala", "venaram serdiya", "vena ram",
  "omprakash karwasara", "thakara ram", "jetharam", "prabhu ram",
  "parbhuram choudhary", "mularam verad", "moolaram moolaram",
  "ganesh bhambhu", "lakharam faroda", "chutraram", "ghanshyam",
  ...(process.env.SENDER_NAMES ? process.env.SENDER_NAMES.split(",").map((s) => s.trim().toLowerCase()) : []),
];
function isKnownSender(line) {
  if (/\d/.test(line)) return false;
  const norm = line.replace(/[^\p{L}\s]/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!norm || norm.split(" ").length > 4) return false;
  return KNOWN_SENDERS.some((s) => norm === s || lev2(norm, s) <= 2);
}

// 💍 PURI JEWELRY PRODUCT LIST (typos samet) — Serdiya ke saare products
const PRODUCT_WORDS_SRC =
  // Chain + saare typos
  "chains?|chen|chan|chin|china|chaina|chian|shain|sikri|sikdi|" +
  // Bali / earrings / jhumka
  "bali|bhali|vali|earring\\w*|earing\\w*|tops|jhum\\w*|jumki|jumka|jhumar|murka|murki|" +
  // Anguthi / ring
  "anguthi|aguthi|aaguthi|anguti|angoothi|anghuthi|anghuti|anuthi|rings?|challa|chhalla|finger|" +
  // Rakhdi
  "rakhdi|rakhri|rakhi|" +
  // Payal
  "payal|pajeb|payjeb|panjeb|" +
  // Mangalsutra
  "mangalsutra|mangalsutr\\w*|magalsutr\\w*|manglsutr\\w*|sutra|sutar|sutr|manglsutar\\w*|mglsutar\\w*|mangal|mangl|" +
  "plate|plet|tabij|taweez|tabiz|kavach|kawach|" +
  // Set / combo
  "set|combo|kombo|jodi|" +
  // Galachen
  "galachen|galchen|" +
  // Bracelet / kada / gokhru
  "bracelet|braclet|braslet|braslate|breslet|barstlet|brshlet|kada|kade|kadda|kda|gokhru|gokharu|gokaru|gokuru|gogru|gogro|chokhar|" +
  // Locket / pendant
  "locket|lockit|laket|loket|locet|locate|choket|pendant|pendal|pendel|pendle|pedals|panel|" +
  // Chudiya / bangles
  "chudi\\w*|churi\\w*|bangdi|bangles?|kangan|kangna|" +
  // Haar / mala / kanthi
  "haar|har|mala|kanthi\\w*|kanti|sohankanthi|" +
  // Nathni
  "nathni|nathiya|nathani|" +
  // Bichiya
  "bichiya|bichhiya|bicchiya|bichudi|" +
  // Waist / arm
  "tagdi|kardhani|kamarband\\w*|bajuband\\w*|baju|" +
  // Mangtika
  "mangtik\\w*|maangtik\\w*|" +
  // Misc jo batches me mile
  "adda|aad|studs|baras|phool|phul|fool|ful|full|long|lung|lunag|loung|zumba|sen|biti|iug|rani|" +
  // Aur products jo baad me mile
  "necklace|neckless|neklace|nekless|necklase|neclas|necles|choker|chokar|chokker|" +
  // v10.10: tevta/tevti (rajasthani gehna), comaset (combo set), barchlet (bracelet)
  "tevta|tevti|tevto|tewta|tewti|comaset|combaset|comboset|barchlet|brachlet|braslat|" +
  // v10.11: ranihar (rani haar), aguti/ahuti (anguthi), baraslet/barshlet (bracelet), suidhaga (bali), nath (kamzor)
  "ranihar|aguti|ahuti|baraslet|barshlet|suidhaga|nath|" +
  // v10.12: barachlet/braclat/braceler/braeslit (bracelet), jukma (jhumka), rkhdi (rakhdi), aanguthi, topas (tops)
  //         (bada/cada/chada/kathi yahan NAHI — wo gaon ke naam bhi hai; unka alag niyam COD ke baad hai)
  "barachlet|braclat|braceler|braeslit|jukma|rkhdi|aanguthi|topas|" +
  // v10.14: hamel/hamail (Hindi हमैल ka angrezi roop), chokhar ke aur roop
  "hamel|hamail|hamell|chokar|chokhr|" +
  "nosepin|nathiya|anklet|payjeb|armlet|brooch|broch|hathphool|hathphul|" +
  "jewellery|jewelry|jwellery|ornament|item|items|maal|mal|watch";

// Devanagari me likhe product (कड़ा, चेन, अंगूठी...) — inhe bhi hatao
const PRODUCT_DEV_RE = /^(?:\d+\s*)?(?:कड़ा|कडा|कड़े|चेन|चैन|चेइन|अंगूठी|अंगुठी|अँगूठी|बाली|बालि|लॉकेट|लोकेट|माला|हार|पायल|पाजेब|झुमका|झुमकी|झुमर|कंगन|चूड़ी|चुड़ी|ब्रेसलेट|ब्रासलेट|मंगलसूत्र|मंगलसुत्र|रखडी|राखड़ी|राखी|गलचेन|गलाचेन|गोखरू|गोखरु|नथनी|नथ|टागडी|तगड़ी|कमरबंद|बाजूबंद|मांगटीका|कोंबो|कोम्बो|सेट|फुल|फूल|जोड़ी|जोडी|मुरका|कंठी|पेंडल|पेंडेंट|तेवटी|तेवटा|तेवटो|चोखर|चोकर|हमैल|हमेल|हंसली)(?:\s|$|[+,\d])/; // v10.10: तेवटी; v10.14: चोखर, हमैल

// 🛡️ HINDI ke ADDRESS-shabd. "चूड़ी बाजार" = BANGLE BAZAAR — jagah ka naam hai,
//    gehna nahi. Latin wale niyam me ye guard pehle se tha, Devanagari me NAHI tha —
//    isi se "चूड़ी बाजार वार्ड नंबर 6, बड़ोद" poora pata ud gaya tha.
const ADDRESS_HINT_DEV_RE = /(बाजार|बजार|मार्केट|मंडी|रोड|सड़क|मार्ग|गली|नगर|नगरी|कॉलोनी|कालोनी|मोहल्ला|मुहल्ला|वार्ड|चौक|चौराहा|तिराहा|सेक्टर|ब्लॉक|लाइन|पुरा|पुर|गांव|गाँव|ग्राम|बस्ती|ढाणी|तहसील|तहसिल|जिला|जिल्ला|पोस्ट|डाकघर|डाक|मकान|मक़ान|प्लॉट|प्लाट|फ्लैट|दुकान|शॉप|भवन|निवास|सदन|हाउस|अपार्टमेंट|सोसायटी|सोसाइटी|टावर|विहार|एन्क्लेव|पार्क|बाग|बगीचा|वाटिका|आश्रम|धर्मशाला|छात्रावास|मंदिर|मस्जिद|गुरुद्वारा|चर्च|स्कूल|विद्यालय|कॉलेज|महाविद्यालय|अस्पताल|हॉस्पिटल|दवाखाना|बैंक|डेयरी|होटल|ढाबा|पेट्रोल|पंप|थाना|कचहरी|तालाब|नदी|पुल|स्टैंड|अड्डा|बस|स्टेशन|रेलवे|हाईवे|बाईपास|पास|निकट|नजदीक|सामने|पीछे|के\s*पास|राजमार्ग|फाटक|नाका|कुआं|कुआँ)/;

// Asli address ke sanket — inme se koi shabd ho to line KABHI product nahi mani jayegi
const ADDRESS_HINT_RE = /\b(road|rd|marg|nagar|nagri|colony|street|gali|chowk|chauraha|circle|bazar|bazaar|market|mandi|mohalla|pura|puram|wadi|vihar|park|complex|society|apartment|tower|plaza|building|niwas|nivas|bhawan|bhavan|sadan|villa|house|makan|plot|flat|room|shop|ward|sector|block|phase|line|near|opp|opposite|behind|samne|pass|paas|village|vill|gaon|gram|post|po|dist|district|jila|tehsil|tahsil|teh|taluka|taluk|city|state|station|stand|bus|depot|school|college|vidyalay\w*|shala|hospital|clinic|medical|temple|mandir|masjid|church|gurudwara|bank|atm|petrol|pump|hotel|dhaba|restaurant|garden|chakki|store|stor|agency|office|factory|godown|godam|farm|dairy|tanki|talab|nadi|pul|bridge|highway|nh|sh|bypass|main|new|old|purana|naya|auto|mobile|motor|cycle|tyre|hardware|electric|electronics|furniture|marble|granite|cement|steel|iron|glass|paint|tiles|sanitary|kirana|karyana|general|provision|super|mart|super\s*market|sweet|mishthan|bhandar|namkeen|bakery|cafe|tea|chai|juice|dairy|milk|gas|cylinder|salon|parlour|parlor|beauty|cloth|garment|readymade|fashion|footwear|shoe|jewell?ers?|jewell?ery|jwell?ers?|jwell?ery|jwelary|sarafa|saraf|zaveri|imitation|opticals?|computer|mobil|photo|studio|press|xerox|stationery|book|toy|gift|sports|hard\s*ware|traders?|trading|enterprises?|industries|udyog|company|pvt|ltd|centre|center|point|palace|residency|heights|enclave|estate|corner|junction|crossing|naka|phatak|tiraha|mata|devi|maharaj|baba|swami|guru|shri|shree|sri|sant|dev)\b/i;

const PRODUCT_LINE_RE = new RegExp(
  `^(?:${PRODUCT_WORDS_SRC})\\b(?!\\s+(?:road|marg|nagar|chowk|chauraha|gali|colony|street|bazar|bazaar|market|mohalla|pura|puram|wadi|park|vihar|complex|mandi|gaon|gram|niwas|bhawan|sadan|villa|house|society|apartment))`,
  "i"
);
// Sirf ASLI product words (qty/unit words alag hai)
const PRODUCT_ONLY_RE = new RegExp(`^(?:${PRODUCT_WORDS_SRC})\\.?$`, "i");

// KAMZOR product-shabd: ye PATE me bhi aate hai, isliye in par line nahi hatai jaati
//   "Netarhat Awasiya Vidyalay 5th SET"   → asli pata (set = kamzor)
//   "Hanuman Sagar Bhart MALA Rajvada"    → asli pata (mala = kamzor)
//   "Lamkhede MALA", "Sundar SEN Colony"  → asli naam
// PAKKE shabd (chain, jhumar, mangalsutra, anguthi...) pate me kabhi nahi aate,
// isliye wo line me kahi bhi dikhe to line product hai.
// Inme wo naam bhi hai jo ASLI JAGAH ke hai:
//   Bali (tehsil, Pali), Payal (shahar, Punjab), Kada (Kaushambi), Kanthi (W.B.),
//   Sikri (Fatehpur Sikri), Challa, Baras — in par line kabhi nahi hategi.
const WEAK_PRODUCT_RE =
  /^(?:set|combo|kombo|jodi|full|long|lung|lunag|loung|rani|sen|biti|iug|adda|aad|plate|plet|mala|har|baju|phool|phul|fool|ful|panel|finger|item|items|maal|mal|chokhar|china|chaina|bali|bhali|vali|kada|kade|kda|sikri|challa|chhalla|baras|kanti|kanthi|mangal|mangl|rakhi|rakhri|rakhdi|murki|murka|chan|chin|chen|payal|nathani|nath)\.?$/i; // v10.11: nath (naam "Bhola Nath" me bhi aata hai)
const isStrongProduct = (t) => PRODUCT_ONLY_RE.test(t) && !WEAK_PRODUCT_RE.test(t);

// Bharatiya gaon/shahar ke naam ke PICHHLE hisse. "Kanti KHERI", "Payal VIHAR",
// "Mangal PURA" — ye JAGAH hai, gehna nahi. Isi se "Rani Hot" / "Mangal Sutra"
// (asli product) alag pehchane jate hai.
const PLACE_SUFFIX_RE =
  /(?:pur|pura|puri|kheri|khera|garh|gadh|wadi|vadi|wada|vada|vas|was|sar|gaon|ganv|abad|nagar|nagri|palli|halli|patti|tola|tanda|bagh|khurd|kalan|dhani|bera|vihar|ser|nada|wala|wali)$/i;
const looksLikePlace = (s) =>
  s.split(/[\s,]+/).some((w) => w.length >= 4 && PLACE_SUFFIX_RE.test(w));
// Qty/unit words — ye AKELE product nahi hai ("SURVEY NO. 70" me "NO." product nahi)
const QTY_TOKEN_RE = /^(?:pc|pcs|pec|pics?|piece|peace|peice|pis|ps|pair|size|saze|no|nag|ng|gm|inch)\.?$/i; // v10.12: "1 peace Bali"
const PRODUCT_TOKEN_RE = new RegExp(
  `^(?:${PRODUCT_WORDS_SRC}|pc|pcs|pec|pics?|piece|peace|peice|pis|ps|pair|size|saze|no|nag|ng|gm|inch)\\.?$`, // v10.12: peace
  "i"
);

// ============================================================
//  RAW NORMALIZER — 1200+ addresses se seekhe saare bigde format
//  (COD ke 12 roop, space/comma wale phone, weight variants)
// ============================================================
// ============================================================
//  DEVANAGARI → HINGLISH (code-level fallback)
//  AI fail/skip ho jaye to bhi Hindi kabhi Sheet me na jaye
// ============================================================
const DEV_MAP = {
  // Swar (independent vowels)
  "अ":"a","आ":"aa","इ":"i","ई":"ee","उ":"u","ऊ":"oo","ऋ":"ri","ए":"e","ऐ":"ai","ओ":"o","औ":"au",
  "ॲ":"a","ऑ":"o","ऍ":"e","ऎ":"e","ऒ":"o","ॠ":"ri","ऌ":"li","ॡ":"li","ॐ":"om",
  // Vyanjan
  "क":"k","ख":"kh","ग":"g","घ":"gh","ङ":"n",
  "च":"ch","छ":"chh","ज":"j","झ":"jh","ञ":"n",
  "ट":"t","ठ":"th","ड":"d","ढ":"dh","ण":"n",
  "त":"t","थ":"th","द":"d","ध":"dh","न":"n",
  "प":"p","फ":"ph","ब":"b","भ":"bh","म":"m",
  "य":"y","र":"r","ल":"l","व":"v","ळ":"l",
  "श":"sh","ष":"sh","स":"s","ह":"h",
  "क़":"q","ख़":"kh","ग़":"g","ज़":"z","ड़":"r","ढ़":"rh","फ़":"f","य़":"y",
  // Matra (dependent vowels)
  "ा":"a","ि":"i","ी":"ee","ु":"u","ू":"oo","ृ":"ri","े":"e","ै":"ai","ो":"o","ौ":"au","ॉ":"o","ॅ":"a",
  // Chihn
  "ं":"n","ँ":"n","ः":"h","्":"","़":"","ऽ":"",
  // Ank
  "०":"0","१":"1","२":"2","३":"3","४":"4","५":"5","६":"6","७":"7","८":"8","९":"9",
};

function devToHinglish(text) {
  if (!/[\u0900-\u097F]/.test(text)) return text;
  // v10.14: Hindi form ke label — line ki shuruat me "गांव : ..." → "Vill ...", "जिला: Chamba" → "Dist Chamba", "डाकघर X" → "PO X"
  text = text
    .replace(/^([ \t]*)गा[ंँ]व\s*[:\-–—]?\s*(?=\S)(?!(?:के|की|का|में|मे|से|वाले|वालों)(?![\u0900-\u097F]))/gmu, "$1Vill ")
    .replace(/(?<![\u0900-\u097F])(?:जिला|जिल्ला|जिल्हा)\s*[:\-–—]\s*/gu, "Dist ")
    .replace(/^([ \t]*)डाक\s*घर\s*[:\-–—]?\s*(?=\S)/gmu, "$1PO ");
  // v10.4: kuch aam shabd seedhe angrezi me ("Pas Men" / "Vard" / "Sektar" nahi)
  text = text
    .replace(/पास\s*में\s*:?/g, "Near")
    .replace(/वार्ड/g, "Ward")
    .replace(/सेक्टर/g, "Sector")
    .replace(/सोसा[यइ]टी/g, "Society")
    .replace(/स्कूल/g, "School") // v10.7
    // v10.8: aam shabd (poore shabd hi, kisi bade shabd ka hissa nahi)
    .replace(/(?<![\u0900-\u097F])सिंह(?![\u0900-\u097F])/g, "Singh")
    .replace(/(?<![\u0900-\u097F])मोबाइल(?![\u0900-\u097F])/g, "Mobile")
    .replace(/(?<![\u0900-\u097F])(?:टॉवर|टावर)(?![\u0900-\u097F])/g, "Tower")
    .replace(/(?<![\u0900-\u097F])(?:फ्लॅट|फ्लैट)(?![\u0900-\u097F])/g, "Flat")
    .replace(/(?<![\u0900-\u097F])ईस्ट(?![\u0900-\u097F])/g, "East")
    .replace(/(?<![\u0900-\u097F])वेस्ट(?![\u0900-\u097F])/g, "West")
    // v10.10: aam shabd jo galat bante the (Panp, Rod, Men, Jaypur, Madhy, Chhattisgadha)
    .replace(/(?<![\u0900-\u097F])(?:पंप|पम्प)(?![\u0900-\u097F])/g, "Pump")
    .replace(/(?<![\u0900-\u097F])(?:रोड़|रोड)(?![\u0900-\u097F])/g, "Road")
    .replace(/(?<![\u0900-\u097F])मेन(?![\u0900-\u097F])/g, "Main")
    .replace(/(?<![\u0900-\u097F])जयपुर(?![\u0900-\u097F])/g, "Jaipur")
    .replace(/(?<![\u0900-\u097F])मध्य\s*प्रदेश(?![\u0900-\u097F])/g, "Madhya Pradesh")
    .replace(/(?<![\u0900-\u097F])छत्तीसगढ़(?![\u0900-\u097F])/g, "Chhattisgarh")
    .replace(/(?<![\u0900-\u097F])दिल्ली(?![\u0900-\u097F])/g, "Delhi")
    .replace(/(?<![\u0900-\u097F])(?:एरिया|ऐरिया)(?![\u0900-\u097F])/g, "Area")
    .replace(/(?<![\u0900-\u097F])(?:बाज़ार|बाजार)(?![\u0900-\u097F])/g, "Bazar")
    .replace(/(?<![\u0900-\u097F])(?:मोबाईल)(?![\u0900-\u097F])/g, "Mobile")
    // v10.11: angrezi shabd jo Hindi me likhe the (Baipas, Phaiktri, Relve, Siti, Pablik, Haus...)
    .replace(/(?<![\u0900-\u097F])(?:बाईपास|बायपास|बाइपास)(?![\u0900-\u097F])/g, "Bypass")
    .replace(/(?<![\u0900-\u097F])(?:फैक्ट्री|फैक्टरी)(?![\u0900-\u097F])/g, "Factory")
    .replace(/(?<![\u0900-\u097F])रेलवे(?![\u0900-\u097F])/g, "Railway")
    .replace(/(?<![\u0900-\u097F])सिटी(?![\u0900-\u097F])/g, "City")
    .replace(/(?<![\u0900-\u097F])क्लासिक(?![\u0900-\u097F])/g, "Classic")
    .replace(/(?<![\u0900-\u097F])क्राउन(?![\u0900-\u097F])/g, "Crown")
    .replace(/(?<![\u0900-\u097F])रिसोर्ट(?![\u0900-\u097F])/g, "Resort")
    .replace(/(?<![\u0900-\u097F])पोस्ट\s*(?:ऑफिस|आफिस|ऑफ़िस)(?![\u0900-\u097F])/g, "Post Office")
    .replace(/(?<![\u0900-\u097F])(?:ऑफिस|आफिस)(?![\u0900-\u097F])/g, "Office")
    .replace(/(?<![\u0900-\u097F])हीरो(?![\u0900-\u097F])/g, "Hero")
    .replace(/(?<![\u0900-\u097F])शोरूम(?![\u0900-\u097F])/g, "Showroom")
    .replace(/(?<![\u0900-\u097F])पब्लिक(?![\u0900-\u097F])/g, "Public")
    .replace(/(?<![\u0900-\u097F])फर्नीचर(?![\u0900-\u097F])/g, "Furniture")
    .replace(/(?<![\u0900-\u097F])हाउस(?![\u0900-\u097F])/g, "House")
    .replace(/(?<![\u0900-\u097F])(?:कंपलेक्स|कॉम्प्लेक्स|काम्प्लेक्स|कॉम्पलेक्स|कम्पलेक्स)(?![\u0900-\u097F])/g, "Complex")
    .replace(/(?<![\u0900-\u097F])(?:इन्दौर|इंदौर)(?![\u0900-\u097F])/g, "Indore")
    .replace(/(?<![\u0900-\u097F])उधमपुर(?![\u0900-\u097F])/g, "Udhampur")
    .replace(/(?<![\u0900-\u097F])न्यू(?![\u0900-\u097F])/g, "New")
    .replace(/(?<![\u0900-\u097F])टाउन(?![\u0900-\u097F])/g, "Town")
    .replace(/(?<![\u0900-\u097F])मोहनपुर(?![\u0900-\u097F])/g, "Mohanpur")
    .replace(/(?<![\u0900-\u097F])मोहनपुरा(?![\u0900-\u097F])/g, "Mohanpura")
    .replace(/(?<![\u0900-\u097F])एसबीडी(?![\u0900-\u097F])/g, "SBD")
    // v10.12: aur angrezi shabd (Hausing Bord Koloni, Phrant, Sekand Get, Pensil, Munbi, Playvud, Steshan, Stor, Bas Dipo, Ejansi, Mil)
    .replace(/(?<![\u0900-\u097F])हाउसिंग(?![\u0900-\u097F])/g, "Housing")
    .replace(/(?<![\u0900-\u097F])बोर्ड(?![\u0900-\u097F])/g, "Board")
    .replace(/(?<![\u0900-\u097F])(?:कॉलोनी|कालोनी|कोलोनी)(?![\u0900-\u097F])/g, "Colony")
    .replace(/(?<![\u0900-\u097F])(?:फ्रंट|फ्रन्ट)(?![\u0900-\u097F])/g, "Front")
    .replace(/(?<![\u0900-\u097F])(?:ऑफ़|ऑफ)(?![\u0900-\u097F])/g, "Of")
    .replace(/(?<![\u0900-\u097F])(?:सेकंड|सेकेंड|सेकण्ड)(?![\u0900-\u097F])/g, "Second")
    .replace(/(?<![\u0900-\u097F])गेट(?![\u0900-\u097F])/g, "Gate")
    .replace(/(?<![\u0900-\u097F])(?:पेंसिल|पेन्सिल)(?![\u0900-\u097F])/g, "Pencil")
    .replace(/(?<![\u0900-\u097F])चौक(?![\u0900-\u097F])/g, "Chowk")
    .replace(/(?<![\u0900-\u097F])(?:मुंबई|मुम्बई)(?![\u0900-\u097F])/g, "Mumbai")
    .replace(/(?<![\u0900-\u097F])(?:प्लायवूड|प्लाईवुड|प्लायवुड|प्लाइवुड|प्लाईवूड)(?![\u0900-\u097F])/g, "Plywood")
    .replace(/(?<![\u0900-\u097F])स्टेशन(?![\u0900-\u097F])/g, "Station")
    .replace(/(?<![\u0900-\u097F])(?:स्टोर|स्टोअर|स्टोर्स)(?![\u0900-\u097F])/g, "Store")
    .replace(/(?<![\u0900-\u097F])बस(?=\s*(?:स्टैंड|स्टेंड|स्टॉप|डिपो|डेपो|अड्डा|अड्डे))/g, "Bus")
    .replace(/(?<![\u0900-\u097F])(?:स्टैंड|स्टेंड)(?![\u0900-\u097F])/g, "Stand")
    .replace(/(?<![\u0900-\u097F])(?:डिपो|डेपो)(?![\u0900-\u097F])/g, "Depot")
    .replace(/(?<![\u0900-\u097F])(?:एजन्सी|एजेंसी|एजेन्सी)(?![\u0900-\u097F])/g, "Agency")
    .replace(/(?<![\u0900-\u097F])मिल(?![\u0900-\u097F])/g, "Mill")
    .replace(/(?<![\u0900-\u097F])(?:गॅस|गैस)(?![\u0900-\u097F])/g, "Gas")
    .replace(/(?<![\u0900-\u097F])मेडिकल(?![\u0900-\u097F])/g, "Medical")
    .replace(/(?<![\u0900-\u097F])होटल(?![\u0900-\u097F])/g, "Hotel")
    .replace(/(?<![\u0900-\u097F])बैंक(?![\u0900-\u097F])/g, "Bank")
    .replace(/(?<![\u0900-\u097F])रायसेन(?![\u0900-\u097F])/g, "Raisen")
    .replace(/(?<![\u0900-\u097F])बारामती(?![\u0900-\u097F])/g, "Baramati")
    // v10.12: rajyon ke sahi naam (Gujrat, Hariyana, Panjab, Karnatak, Maharashtr, Asam, Gova, Keral)
    .replace(/(?<![\u0900-\u097F])महाराष्ट्र(?![\u0900-\u097F])/g, "Maharashtra")
    .replace(/(?<![\u0900-\u097F])गुजरात(?![\u0900-\u097F])/g, "Gujarat")
    .replace(/(?<![\u0900-\u097F])(?:हरियाणा|हरियाना)(?![\u0900-\u097F])/g, "Haryana")
    .replace(/(?<![\u0900-\u097F])पंजाब(?![\u0900-\u097F])/g, "Punjab")
    .replace(/(?<![\u0900-\u097F])कर्नाटक(?![\u0900-\u097F])/g, "Karnataka")
    .replace(/(?<![\u0900-\u097F])पश्चिम\s*बंगाल(?![\u0900-\u097F])/g, "West Bengal")
    .replace(/(?<![\u0900-\u097F])असम(?![\u0900-\u097F])/g, "Assam")
    .replace(/(?<![\u0900-\u097F])गोवा(?![\u0900-\u097F])/g, "Goa")
    .replace(/(?<![\u0900-\u097F])केरल(?![\u0900-\u097F])/g, "Kerala")
    // v10.13: aur shabd (Ji → Dist (Marathi jila), MP, Betul, Plaza, Circle, South, Near By, Lucknow, Barmer, New Delhi, Phase, Block, Gaon, Railway, Pure Veg, Dairy, Opp, Kothrud, Singh, Spare Parts, Engine, Workshop)
    .replace(/(?<![\u0900-\u097F])जि(?![\u0900-\u097F])/g, "Dist")
    .replace(/(?<![\u0900-\u097F])एमपी(?![\u0900-\u097F])/g, "MP")
    .replace(/(?<![\u0900-\u097F])बैतूल(?![\u0900-\u097F])/g, "Betul")
    .replace(/(?<![\u0900-\u097F])(?:प्लाजा|प्लाज़ा)(?![\u0900-\u097F])/g, "Plaza")
    .replace(/(?<![\u0900-\u097F])(?:सर्कल|सर्किल)(?![\u0900-\u097F])/g, "Circle")
    .replace(/(?<![\u0900-\u097F])साउथ(?![\u0900-\u097F])/g, "South")
    .replace(/(?<![\u0900-\u097F])नियर(?![\u0900-\u097F])/g, "Near")
    .replace(/(?<![\u0900-\u097F])बाय(?![\u0900-\u097F])/g, "By")
    .replace(/(?<![\u0900-\u097F])लखनऊ(?![\u0900-\u097F])/g, "Lucknow")
    .replace(/(?<![\u0900-\u097F])(?:बाड़मेर|बाडमेर|बाड़मेर)(?![\u0900-\u097F])/g, "Barmer")
    .replace(/(?<![\u0900-\u097F])नई(?=\s*Delhi)/g, "New")
    .replace(/(?<![\u0900-\u097F])(?:फेस|फेज)(?![\u0900-\u097F])/g, "Phase")
    .replace(/(?<![\u0900-\u097F])(?:ब्लॉक|ब्लाक|ब्लोक)(?![\u0900-\u097F])/g, "Block")
    .replace(/(?<![\u0900-\u097F])(?:गांव|गाँव)(?![\u0900-\u097F])/g, "Gaon")
    .replace(/(?<![\u0900-\u097F])रेल्वे(?![\u0900-\u097F])/g, "Railway")
    .replace(/(?<![\u0900-\u097F])(?:प्युअर|प्योर)(?![\u0900-\u097F])/g, "Pure")
    .replace(/(?<![\u0900-\u097F])(?:व्हेज|वेज)(?![\u0900-\u097F])/g, "Veg")
    .replace(/(?<![\u0900-\u097F])(?:डेअरी|डेयरी|डेरी)(?![\u0900-\u097F])/g, "Dairy")
    .replace(/(?<![\u0900-\u097F])टर्नर(?![\u0900-\u097F])/g, "Turner")
    .replace(/(?<![\u0900-\u097F])(?:ऑपोज़िट|ऑपोजिट|अपोजिट|ऑपोसिट)(?![\u0900-\u097F])/g, "Opp")
    .replace(/(?<![\u0900-\u097F])(?:क्लेमेनटाउन|क्लेमेंटटाउन|क्लेमेंट\s*टाउन)(?![\u0900-\u097F])/g, "Clement Town")
    .replace(/(?<![\u0900-\u097F])(?:वेजिटबल|वेजिटेबल)(?![\u0900-\u097F])/g, "Vegetable")
    .replace(/(?<![\u0900-\u097F])कालनी(?![\u0900-\u097F])/g, "Colony")
    .replace(/(?<![\u0900-\u097F])रोङ(?![\u0900-\u097F])/g, "Road")
    .replace(/(?<![\u0900-\u097F])(?:कोथरूङ|कोथरूड|कोथरुड)(?![\u0900-\u097F])/g, "Kothrud")
    .replace(/(?<![\u0900-\u097F])सिह(?![\u0900-\u097F])/g, "Singh")
    .replace(/(?<![\u0900-\u097F])(?:जमींदारा|ज़मींदारा)(?![\u0900-\u097F])/g, "Zamindara")
    .replace(/(?<![\u0900-\u097F])स्पेयर(?![\u0900-\u097F])/g, "Spare")
    .replace(/(?<![\u0900-\u097F])(?:पार्ट्स|पार्टस)(?![\u0900-\u097F])/g, "Parts")
    .replace(/(?<![\u0900-\u097F])(?:इंजन|इंजिन)(?![\u0900-\u097F])/g, "Engine")
    .replace(/(?<![\u0900-\u097F])(?:वर्कशॉप|वर्कशाप)(?![\u0900-\u097F])/g, "Workshop")
    .replace(/(?<![\u0900-\u097F])नं\.?(?=\s*\d)/g, "No.")
    // v10.14: College, High, Building, Farm, Lane, Hospital, Suratgarh, Ganganagar, Siddharthnagar; जिला → Dist, डाकघर → PO
    .replace(/(?<![\u0900-\u097F])(?:कॉलेज|कालेज|कॉलिज)(?![\u0900-\u097F])/g, "College")
    .replace(/(?<![\u0900-\u097F])हाई(?![\u0900-\u097F])/g, "High")
    .replace(/(?<![\u0900-\u097F])(?:बिल्डिंग|बिल्डींग)(?![\u0900-\u097F])/g, "Building")
    .replace(/(?<![\u0900-\u097F])(?:फॉर्म|फार्म|फ़ार्म)(?![\u0900-\u097F])/g, "Farm")
    .replace(/(?<![\u0900-\u097F])लेन(?![\u0900-\u097F])/g, "Lane")
    .replace(/(?<![\u0900-\u097F])(?:हॉस्पिटल|हास्पिटल|हॉस्पीटल|हासफिटल|हॉसपिटल)(?![\u0900-\u097F])/g, "Hospital")
    .replace(/(?<![\u0900-\u097F])(?:सूरतगढ़|सूरतगढ)(?![\u0900-\u097F])/g, "Suratgarh")
    .replace(/(?<![\u0900-\u097F])गंगानगर(?![\u0900-\u097F])/g, "Ganganagar")
    .replace(/(?<![\u0900-\u097F])(?:सिद्धार्थनगर|सिद्धार्थ\s*नगर)(?![\u0900-\u097F])/g, "Siddharthnagar")
    .replace(/(?<![\u0900-\u097F])(?:जिला|जिल्ला|जिल्हा)(?![\u0900-\u097F])/g, "Dist")
    .replace(/(?<![\u0900-\u097F])(?:डाकघर|डाक\s*घर)(?![\u0900-\u097F])/g, "PO");
  if (!/[\u0900-\u097F]/.test(text)) return text;
  text = text.replace(/[\u0958-\u095F]/g, (c) => c.normalize("NFD")); // v10.11: jude nukta akshar (ड़) alag karo
  const CONS = "कखगघङचछजझञटठडढणतथदधनपफबभमयरलवळशषसहक़ख़ग़ज़ड़ढ़फ़य़";
  const MATRA = "ािीुूृेैोौॉॅ";
  const VOWEL = "अआइईउऊऋएऐओऔऑॲऍऎऒॠऌॡ";

  // Har Devanagari shabd ko alag-alag transliterate karo
  return text.replace(/[\u0900-\u097F]+/g, (word) => {
    const ch = [...word];
    const syl = []; // { c: vyanjan-dhwani, v: swar-dhwani, nasal: bool, inherent: bool }
    for (let i = 0; i < ch.length; i++) {
      const c = ch[i];
      if (CONS.includes(c)) {
        const s = { c: DEV_MAP[c] || "", v: "a", nasal: false, inherent: true };
        let j = i + 1;
        if (ch[j] === "़") { j++; i = j - 1; } // nukta (v10.11: nukta ko bhi kha lo, warna akhir me faltu "a" judta tha — "Pipada")
        if (ch[j] === "्") { s.v = ""; s.inherent = false; i = j; }
        else if (MATRA.includes(ch[j])) { s.v = DEV_MAP[ch[j]] || ""; s.inherent = false; i = j; }
        // anusvara / chandrabindu vowel ke BAAD aata hai
        let k = i + 1;
        while (ch[k] === "ं" || ch[k] === "ँ") { s.nasal = true; i = k; k++; }
        if (ch[k] === "ः") { s.v += "h"; i = k; }
        syl.push(s);
      } else if (VOWEL.includes(c)) {
        const s = { c: "", v: DEV_MAP[c] || "", nasal: false, inherent: false };
        let k = i + 1;
        while (ch[k] === "ं" || ch[k] === "ँ") { s.nasal = true; i = k; k++; }
        syl.push(s);
      } else if (MATRA.includes(c) || c === "ं" || c === "ँ" || c === "ः" || c === "्" || c === "़" || c === "ऽ") {
        continue; // akela matra — chhod do
      } else {
        syl.push({ c: DEV_MAP[c] !== undefined ? DEV_MAP[c] : c, v: "", nasal: false, inherent: false });
      }
    }

    // --- SCHWA DELETION (Hindi ka asli niyam) ---
    // 1) Shabd ke aakhir ka inherent "a" hamesha hatao (Ram, na ki Rama)
    for (let i = syl.length - 1; i >= 0; i--) {
      if (syl[i].c) { if (syl[i].inherent && !syl[i].nasal) syl[i].v = ""; break; }
    }
    // 2) Beech ka inherent "a" hatao jab dono taraf swar ho (Jodhpur, na ki Jodhapur)
    for (let i = 1; i < syl.length - 1; i++) {
      if (!syl[i].inherent || syl[i].nasal || !syl[i].c) continue;
      const prevHasVowel = syl[i - 1].v && syl[i - 1].v !== "";
      const nextHasVowel = syl[i + 1].v && syl[i + 1].v !== "";
      if (prevHasVowel && nextHasVowel) syl[i].v = "";
    }

    let out = "";
    for (const s of syl) out += s.c + s.v + (s.nasal ? "n" : "");
    // Indian address style: "ee"→"i", "oo"→"u" (Churu, Dhule, Tahsil — na ki Chooroo)
    out = out.replace(/ee/g, "i").replace(/oo/g, "u");
    // v10.10: shabd ke aakhir ka "गढ़" = "garh" (राजगढ़ → Rajgarh, किशनगढ़ → Kishnagarh)
    if (/ग(?:\u0922\u093C|\u095D|\u0922)$/.test(word)) out = out.replace(/gadha?$/, "garh"); // sirf jab Hindi shabd sach me "गढ़" pe khatam ho
    // "ड़" wala "d" aksar "r" bolte hai (Barmer, na ki Badamer)
    return out.replace(/([a-z])\1{2,}/gi, "$1$1");
  });
}

// Har line ko Title Case me (Hinglish output saaf dikhe)
function titleCaseHinglish(text) {
  return text
    .split("\n")
    .map((l) =>
      l.replace(/(?<![\p{L}\p{N}_'’])([a-z])([a-z'’]*)/gu, (m, a, b) => a.toUpperCase() + b) // v10.4: Baker's (Baker'S nahi)
    )
    .join("\n");
}

// v10.11: Greek/Russian ke hamshakal akshar ("Kulamani Ναiκ") → angrezi
const LOOKALIKE = { "Α":"A","Β":"B","Ε":"E","Ζ":"Z","Η":"H","Ι":"I","Κ":"K","Μ":"M","Ν":"N","Ο":"O","Ρ":"P","Τ":"T","Υ":"Y","Χ":"X",
  "α":"a","ε":"e","ι":"i","κ":"k","ν":"v","ο":"o","ρ":"p","τ":"t","υ":"u","χ":"x",
  "А":"A","В":"B","Е":"E","К":"K","М":"M","Н":"H","О":"O","Р":"P","С":"C","Т":"T","Х":"X",
  "а":"a","е":"e","о":"o","р":"p","с":"c","у":"y","х":"x","і":"i" };
function normalizeRaw(raw) {
  let t = raw.replace(/[\u0370-\u03FF\u0400-\u04FF]/g, (c) => LOOKALIKE[c] || c);
  // v10.13: fancy font naam ("𝓝𝓪𝓻𝓪𝔂𝓪𝓷" / "Ｒａｍ") → saade akshar; sajawati nishan (꧁ ༒ ☬ ★) hatao
  t = t.replace(/[\u{1D400}-\u{1D7FF}\uFF01-\uFF5E]/gu, (c) => c.normalize("NFKC"));
  t = t.replace(/[\uA9C1\uA9C2\u0F04-\u0F14\u0F3A-\u0F3D\u2605\u2606\u262C\u2740-\u277F]/g, "");
  // v10.13: phone se chipka akela akshar ("l9380464969") → sirf number
  t = t.replace(/(^|[\s:,(])[A-Za-z]([6-9]\d{9})(?!\d)/gm, "$1$2");

  // --- PHONE: space se toota number jodo ---
  t = t.replace(/(?<!\d)((?:\+?91[\s-]?)?[6-9]\d{4})\s+(\d{5})(?!\d)/g, (m, a, b) => a.replace(/\s/g, "") + b);
  t = t.replace(/(?<!\d)([6-9]\d{3})\s+(\d{6})(?!\d)/g, "$1$2");
  t = t.replace(/(?<!\d)([6-9]\d{5})\s+(\d{4})(?!\d)/g, "$1$2");
  // --- PHONE: comma se jude do number alag lines pe ---
  t = t.replace(/(?<!\d)([6-9]\d{9})\s*,\s*([6-9]\d{9})(?!\d)/g, "$1\n$2");

  // v10.10: "COD_1000-100=900" / "COD,1800-100=1700" → "COD 1000-100=900"
  t = t.replace(/\b(COD|cod|Cod)[ \t]*[_,][ \t]*(?=\d)/g, "COD ");
  // --- COD: har bigda roop ek jaisa ---
  // "COD" label ke baad amount agli line pe ho to jod do
  t = t.replace(/^\s*(cod|c\.?o\.?d\.?|payment|pement|iug)\s*:?\s*$\n\s*([\d,]+(?:\s*[-=]\s*[\d,]+)*)/gim, "COD $2");
  // ₹ symbol, colon, extra "=" hatao
  // (?![A-Za-z]) zaruri hai — warna "Pin code" ka "cod" bhi COD ban jata tha.
  // Lekin digit chalega, taaki "COD1500" bhi pakda jaye.
  // v10.4: "pin cod 845456" PINCODE hai, COD nahi — "pin" ke turant baad wala "cod" chhodo.
  //        "CDO:3000-200=2800" (typo) bhi COD hai.
  t = t.replace(/(?<![A-Za-z])(?<!\bpin\s{0,3})(cod|cdo|c\.o\.d\.?|payment|pement|pyment)(?![A-Za-z])\s*[.:=-]*\s*₹?\s*/gi, "COD ");
  t = t.replace(/\bCOD\s+(?:COD\s+)+/g, "COD "); // v10.8: "COD COD 2000-200=1800" → ek hi COD
  // v10.9: "_" ko alag karne wala nishan: "1500_100=1400" → "1500-100=1400", "Add_..." / "Code _457114" → "Add: ..."
  t = t.replace(/(\d)[ \t]*_[ \t]*(\d)/g, "$1-$2");
  t = t.replace(/^([ \t]*(?:pin[ \t]*code|add|addr|address|code|pin|pincode|vill|village|po|post|teh|tehsil|dist|district|mob|mobile|ph|phone|name))[ \t]*_[ \t]*(?=\S)/gim, "$1: "); // sirf label ke baad ka "_" (naam "Ramesh_kumar" mat chhedo)
  // Bina label ke sirf paisa: "₹1000=100=900" / "Rs. 1500" / "INR 1500" → COD maan lo
  // (₹/Rs ke turant baad digit ho tabhi — "Rsingh" jaisa naam safe)
  // v10.7: SIRF tab jab line me paisa hi ho ("₹7 Yadav Nagar" makan no. hai, COD nahi)
  t = t.replace(/^[ \t]*(?:₹|rs\.?|inr)[ \t]*(?=[\d,]+(?:[ \t]*[-=+][ \t]*[\d,]+)*[ \t]*(?:\/-|only)?[ \t]*$)/gim, "COD ");
  // v10.7: "₹7 Yadav Nagar" → "7 Yadav Nagar" (galti se lage ₹ ko hatao, number rakho)
  t = t.replace(/^[ \t]*₹[ \t]*(?=\d{1,5}[ \t]+(?!(?:cod|cash|only|rs|inr|payment|total|amount)\b)[A-Za-z]{3,})/gim, "");
  // "1500=100=1400" → "1500-100=1400"   |   "1500-100-1400" → "1500-100=1400"
  t = t.replace(/(COD\s+[\d,]+)\s*=\s*([\d,]+)\s*=\s*([\d,]+)/gi, "$1-$2=$3");
  t = t.replace(/(COD\s+[\d,]+)\s*-\s*([\d,]+)\s*-\s*([\d,]+)/gi, "$1-$2=$3");
  t = t.replace(/(COD\s+[\d,]+)\s*-\s*([\d,]+)\s*[.]\s*([\d,]+)/gi, "$1-$2=$3");
  t = t.replace(/(COD\s+[\d,]+\s*-\s*[\d,]+\s*=)\s*-\s*([\d,]+)/gi, "$1$2");
  // COD line ke numbers se comma hatao (1,400 → 1400)
  t = t.replace(/^[ \t]*(COD[^\n]*)$/gim, (m) => m.replace(/(\d),(\d)/g, "$1$2")); // v10.12: aage space wali " COD 3,800" bhi
  // v10.12: "50G FORM jamna CHODHARY" — weight aur From ek hi line me → do line
  t = t.replace(/^([ \t]*\d{1,4}[ \t]*(?:g|gm|gms|gram|grams)\.?)[ \t]+((?:from|form)\b[^\n]*)$/gim, "$1\n$2");
  // COD ke aas-paas ke extra space saaf
  t = t.replace(/^COD\s+([\d]+)\s*-\s*([\d]+)\s*=\s*([\d]+)\s*$/gim, "COD $1-$2=$3");

  // v10.14: "ROOM NO" / "Home no" akela label, number agli line pe ("-B-405", "10, JYOTSANA ...") → ek line
  t = t.replace(/^([ \t]*(?:room|house|home|flat|plot|shop|h\.?)[ \t]*(?:no|number|nu)\.?[ \t]*[:\-]?)[ \t]*\n[ \t]*-?[ \t]*(?=[A-Za-z]?[-\/]?\d)(?![6-9]\d{9}(?!\d))(?!\d{6}(?!\d))/gim, "$1 ");

  // --- WEIGHT: 54gm / 75 gm / 75G / 100gms → 54g ---
  // v10.13: "246 gram Barnavad" — yahan "gram" GAANV hai (aage jagah ka naam), weight nahi
  //          ("75 gram chain" me aage product hai — wo weight hi hai)
  //  v10.14: "G301 G block" — number se pehle akshar chipka hai (makan number), aur aage shabd hai → "G" block ka naam, weight nahi
  t = t.replace(/(?<=\d)[ \t]*(gms?|grams?|G)\b(?=([ \t]*([A-Za-z]{3,}))?)/g, (m, u, a, w, off, whole) =>
    (/^grams?$/.test(u) && w && !PRODUCT_ONLY_RE.test(w) && !/^(?:only|weight|wt|total|approx|hai|he|ka|ki|ke)$/i.test(w)) ||
    (u === "G" && w && /\s/.test(m) && /[A-Za-z][-\/]?\d+$/.test(whole.slice(Math.max(0, off - 8), off))) ? m : "g"); // v10.6: sirf usi line me (agli line ka "G 146" weight nahi)

  return t;
}

const COD_WORDS = "cod|cdo|c\\.?o\\.?d\\.?|payment|pement|pyment|paymet|paymnt|pymt|pymet|peyment|pay|cash|amount|total|rate";


// ============================================================
//  📄 EXCEL (.xlsx) PADHNE WALA — koi NAYI library nahi lagti.
//  .xlsx asal me ek ZIP hai; Node ke apne zlib se khol kar
//  column A ki saari lines nikal lete hai.
// ============================================================
// ===== Chhota XLSX reader — KOI nayi library nahi, Node ka apna zlib =====

// ZIP ke andar ki files nikalo (central directory se — sabse bharosemand)
function unzip(buf) {
  const files = {};
  // End of Central Directory dhundho (peeche se)
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("ZIP kharab hai (EOCD nahi mila)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16); // central directory ka start
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    // Local header se asli data ka offset
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    try {
      files[name] = method === 0 ? raw : zlib.inflateRawSync(raw);
    } catch { /* is file ko chhod do */ }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const unescapeXml = (s) =>
  s.replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
   .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
   .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
   .replace(/&amp;/g, "&");

// <si> ke andar ke saare <t> jod do (rich-text wale cell ke liye)
function sharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    let txt = "";
    const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tRe.exec(m[1]))) txt += unescapeXml(t[1]);
    out.push(txt);
  }
  return out;
}

// Sheet ka column A padho
function columnA(xml, shared) {
  const rows = [];
  const rowRe = /<row[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let r;
  while ((r = rowRe.exec(xml))) {
    const rowNum = +r[1];
    const cRe = /<c\s+[^>]*r="([A-Z]+)(\d+)"([^>]*)>([\s\S]*?)<\/c>/g;
    let c, val = "";
    while ((c = cRe.exec(r[2]))) {
      if (c[1] !== "A") continue;                       // sirf column A
      const attrs = c[3] || "";
      const body = c[4] || "";
      const tMatch = /t="([^"]+)"/.exec(attrs);
      const type = tMatch ? tMatch[1] : "n";
      if (type === "s") {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (v) val = shared[+v[1]] ?? "";
      } else if (type === "inlineStr") {
        let txt = "";
        const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
        let t;
        while ((t = tRe.exec(body))) txt += unescapeXml(t[1]);
        val = txt;
      } else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (v) val = unescapeXml(v[1]);
      }
      break;
    }
    rows[rowNum - 1] = val;
  }
  return rows;
}

// Buffer se column A ki saari lines (khali hataye bina — index bana rehta hai)
function readColumnA(buf) {
  const files = unzip(buf);
  const shared = sharedStrings(files["xl/sharedStrings.xml"]?.toString("utf8"));
  const sheetName = Object.keys(files)
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort()[0];
  if (!sheetName) throw new Error("Sheet nahi mila");
  return columnA(files[sheetName].toString("utf8"), shared);
}


// CSV bhi chalega — pehla column, quotes ka dhyan rakhte hue
function csvColumnA(text) {
  const rows = [];
  let cell = "", row = [], q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row[0] || ""); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row[0] || ""); }
  return rows;
}

// ============================================================
//  FORMAT ENFORCER — output ka order HAMESHA fix rahe:
//  Name → Phone(s) → Address lines → (State) → Pincode → COD → Weight
// ============================================================
function enforceFormat(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const phones = [], addr = [];
  let pin = "", cod = "", wt = "";
  for (const l of lines) {
    if (/^[6-9]\d{9}$/.test(l)) { phones.push(l); continue; }
    if (/^\d{6}$/.test(l)) { if (!pin) pin = l; else addr.push(l); continue; }
    if (/^COD\s+[\d,]/i.test(l)) { if (!cod) cod = l; else addr.push(l); continue; }
    const wm = l.match(/^(\d+)\s*g(m|ms|ram|rams)?\.?$/i);
    if (wm) { if (!wt) wt = wm[1] + "g"; else addr.push(wm[1] + "g"); continue; }
    addr.push(l);
  }
  const name = addr.shift() || "";
  // S/O, W/O, D/O (son/wife/daughter of) naam ki pehchaan ka hissa hai — phone se PEHLE,
  // naam ke saath rakho. (Slash zaruri: "KHICHAN S.O" = Sub Office, wo address me hi rahega.
  //  C/O = care of, wo bhi address me hi rahega.)
  const relation = [];
  while (addr.length && /^(?:[SWD]\s*\/\s*[O0]\b|son\s+of\b|wife\s+of\b|daughter\s+of\b)/i.test(addr[0])) {
    relation.push(addr.shift());
  }
  return [name, ...relation, ...phones, ...addr, pin, cod, wt].filter(Boolean).join("\n");
}

// NOTE (v7.2): India Post pincode-verification poora HATA diya gaya hai.
// Reseller jo pincode likhe wahi final — bot koi suggestion/warning nahi deta.

// AI output me state missing ho to pincode se add karo (waisa hi jaisa regex karta hai)
function ensureStateLine(text) {
  return text; // State/District bot khud se add nahi karta (sirf reseller ka likha rahega)
  /* eslint-disable */
  const out = text.split("\n");
  const pinLine = out.find((l) => /^\d{6}$/.test(l.trim()));
  if (!pinLine) return text;
  const opts = PIN_STATE[parseInt(pinLine.trim().substring(0, 2))] || [];
  const mila = opts.some((s) =>
    s.toLowerCase().split(/\s+/).some((w) => w.length >= 3 && text.toLowerCase().includes(w))
  );
  if (!mila && opts.length === 1) {
    const idx = out.findIndex((l) => l.trim() === pinLine.trim());
    out.splice(idx, 0, opts[0]);
  }
  return out.join("\n");
  /* eslint-enable */
}

// AI ne regex-cleaned address ka koi word to nahi kha liya? (data-loss check)
// Sirf ASCII words check hote hai (Hindi→Hinglish transliteration me Hindi tokens skip)
// Chhota edit-distance (spelling sudhaar pakadne ke liye): 2 tak ka farak = wahi word
function lev2(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
    if (Math.min(...prev) > 2) return 3; // jaldi nikal jao
  }
  return prev[n];
}

function aiMissingWords(regexCleaned, aiCleaned) {
  const aiLow = aiCleaned.toLowerCase();
  const aiWords = aiLow.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const skip = new Set(["near","pass","post","dist","city","vill","state","tahsil","tehsil","house","distrik","district","village","jila","jilla","teshi","tahshil","tehshil","distt","distic","gaon","gram","mohalla","ward","street","circle","chowk"]);
  const isProductWord = (t) => PRODUCT_TOKEN_RE.test(t);
  const missing = [];
  const isStateLine = (s) =>
    Object.values(PIN_STATE).some((arr) => arr.some((st) => st.toLowerCase() === s.trim().toLowerCase()));
  for (const line of regexCleaned.split("\n")) {
    if (/^COD\s/i.test(line) || /^[6-9]\d{9}$/.test(line) || /^\d{6}$/.test(line) || /^\d+g$/i.test(line)) continue;
    if (isStateLine(line)) continue; // state regex ne khud add kiya tha — AI pe iska ilzaam nahi
    for (const tok of line.split(/[^A-Za-z]+/)) {
      if (tok.length < 4) continue;
      if (skip.has(tok.toLowerCase())) continue;
      if (isProductWord(tok)) continue; // product word AI ne hataya = SAHI kiya
      const tokL = tok.toLowerCase();
      const mila = aiLow.includes(tokL) || aiWords.some((w) => lev2(w, tokL) <= 2); // spelling-sudhaar = wahi word
      if (!mila) missing.push(tok);
    }
  }
  return [...new Set(missing)];
}

// Bhejne wale (From/👤) ka naam AI ne address me ghusa diya ho ("Near Udaram Siyag") to line hatao
function scrubSenderFromCleaned(cleanedText, rawText) {
  const senders = []; // Roman/English sender-name pieces (footer Devanagari ho to yahan nahi aayega)
  for (const l of rawText.split("\n")) {
    // 👤 footer — poora naam (Devanagari ho ya Roman, dono capture)
    const m = l.match(/^👤\s*(.+?)\s*\(ID:/u);
    if (m) {
      const n = m[1].replace(/[^\p{L}\p{N}@_\s]/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
      if (n.length > 5) senders.push(n);
      // Footer me @username ho (Roman/ASCII hamesha) to wo bhi pakdo — cross-script gap bharta hai
      const um = l.match(/@([A-Za-z0-9_]{4,})/);
      if (um) senders.push(um[1].toLowerCase().replace(/_/g, " "));
    }
    // "From X" — lenient: line ke aakhir tak strict match nahi, jo bhi Roman naam mile le lo
    const fm = l.match(/^(?:from|form|forum|frm|fram|frome|froam|farom)\b\s*[.:\-]?\s*([A-Za-z][A-Za-z\s]{2,40})/i);
    if (fm) {
      const n = fm[1].replace(/\s+/g, " ").trim().toLowerCase();
      if (n.length > 3) senders.push(n);
    }
    // "From" akela likha ho aur NAAM agli line par ho ("From\nUdaram siyag") — dono lines jodo
  }
  // "From" akela line + agli line naam wali — do-line pattern bhi pakdo
  const rawLines = rawText.split("\n").map((l) => l.trim());
  for (let i = 0; i < rawLines.length - 1; i++) {
    if (/^(from|form|forum|frm|fram)\.?$/i.test(rawLines[i])) {
      const nxt = rawLines[i + 1];
      if (/^[A-Za-z][A-Za-z\s]{2,40}$/.test(nxt)) senders.push(nxt.toLowerCase().trim());
    }
  }

  if (!senders.length) return { text: cleanedText };
  let removed = null;
  const outLines = cleanedText.split("\n").filter((l, i) => {
    if (i === 0) return true; // customer ka naam kabhi mat chhedo
    const low = l.replace(/^near\s+/i, "").toLowerCase().trim(); // "Near Udaram Siyag" → "udaram siyag"
    const words = low.split(/\s+/).filter((w) => w.length >= 4);
    const hit =
      words.length > 0 &&
      senders.some((s) => {
        const sWords = s.split(/\s+/).filter((w) => w.length >= 4);
        if (!sWords.length) return low.includes(s);
        // Kam se kam 70% words match ho (fuzzy, order/spelling farak chalega)
        const matchCount = words.filter((w) => sWords.some((sw) => sw === w || lev2(sw, w) <= 2)).length;
        return matchCount / words.length >= 0.7 || matchCount / sWords.length >= 0.7;
      }) &&
      l.split(/\s+/).length <= 6;
    if (hit) removed = l.trim();
    return !hit;
  });
  return { text: outLines.join("\n"), removed };
}

// AI ne District galat likha ho to India Post ke hisab se theek karo
function fixDistrictLine(cleanedText, correctDistrict) {
  // Bot ab District KHUD nahi badlega — sirf batayega ki reseller ka District pincode se mel nahi khata
  const m = cleanedText.match(/^district\s*:\s*(.+)$/im);
  if (!m) return { text: cleanedText };
  const cur = m[1].trim();
  if (cur.toLowerCase() === correctDistrict.toLowerCase() || lev2(cur.toLowerCase(), correctDistrict.toLowerCase()) <= 2) {
    return { text: cleanedText };
  }
  return { text: cleanedText, mismatch: cur }; // text NAHI badla — sirf mismatch flag
}

// 🚨 GADHA HUA WEIGHT hatao — output ka "Ng" raw me hona HI chahiye.
//    (Kabhi AI/koi aur 150g jaisa number bana deta hai jo raw me hai hi nahi)
function stripFakeWeight(text, rawText) {
  const rawDigits = rawText.replace(/[\s\-,.]/g, "");
  let removed = null;
  const out = text.split("\n").filter((line) => {
    const m = line.trim().match(/^(\d{1,4})\s*g$/i);
    if (!m) return true;
    const num = m[1];
    // Raw me ye number "Ng"/"Ngm" ke roop me ya akela khada hona chahiye
    const okAsWeight = new RegExp(`(?<!\\d)${num}\\s*(?:g|gm|gms|gram)`, "i").test(rawText);
    // Raw ki kisi line pe akela number khada ho ("20") — wo bhi asli weight hai
    const okAlone = rawText.split("\n").some((r) => r.trim() === num);
    if (okAsWeight || okAlone) return true;
    removed = line.trim();
    return false; // raw me hai hi nahi → GADHA hua → HATAO
  });
  return { text: out.join("\n"), removed };
}

// 🚨 AI ne KHUD SE District/State/Post Office/Tehsil gadha to hatao.
//    Rule: label ka naam raw me (ya uske Hinglish roop me) hona HI chahiye.
function stripFabricatedLabels(aiText, rawText) {
  // Raw ko Roman me laao taaki Hindi likha naam bhi match ho jaye
  const rawHing = (devToHinglish(rawText) + " " + rawText).toLowerCase();
  const rawWords = rawHing.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const removed = [];

  // v10.6: label ka PARIVAAR raw me hi na ho ("District" kahin nahi likha) → sirf label hatao, naam rakho
  const LABEL_FAMILY = [
    /^(?:district|dist|distt|distr|dis|jila|jilla|zila)$/, /^state$/, /^(?:post|po|p\.?o|dak|dakghar)$/,
    /^(?:tehsil|tahsil|teh|tehsi|taluka|taluk|tal|tq)$/, /^(?:mandal)$/, /^(?:village|vill|vpo|gaon|gav|gram|ganv|mu)$/, /^city$/,
  ];
  const rawToks = rawHing.split(/[^a-z.]+/).filter(Boolean);
  const labelInRaw = (lab) => {
    const l = lab.toLowerCase().replace(/\s+/g, "");
    const fam = LABEL_FAMILY.find((re) => re.test(l)) || (/^postoffice$/.test(l) ? LABEL_FAMILY[2] : null);
    if (!fam) return true;
    return rawToks.some((t) => fam.test(t) || fam.test(t.replace(/\./g, "")) || (/^mandal/.test(t) && fam.test("mandal")) ||
      (/^post/.test(t) && fam === LABEL_FAMILY[2]) || (/^dist/.test(t) && fam === LABEL_FAMILY[0]));
  };
  const out = aiText.split("\n").map((line) => {
    const lm = line.match(/^\s*(district|dist|state|post\s*office|tehsil|taluka|mandal|village|city)\s*:\s*(.+)$/i);
    if (lm && !labelInRaw(lm[1])) {
      // sirf tab label hatao jab NAAM raw me ho — naam bhi gadha ho to line neeche wale niyam se poori hategi
      const vw = lm[2].split(/[^A-Za-z]+/).filter((w) => w.length >= 3);
      const naamRawMe = vw.length && vw.every((w) => { const wl = w.toLowerCase(); return rawHing.includes(wl) || rawWords.some((rw) => lev2(rw, wl) <= 2); });
      if (naamRawMe) { removed.push(lm[1] + ":"); return lm[2].trim(); }
    }
    return line;
  }).filter((line) => {
    const m = line.match(
      /^\s*(district|dist|jila|jilla|state|post\s*office|p\.?o|tehsil|tahsil|teh|taluka|taluk|village|vill|gaon|city)\s*[:\-]\s*(.+)$/i
    );
    if (!m) return true;
    const value = m[2].trim();
    // Har asli shabd (3+ akshar) raw me hona chahiye — warna ye AI ka banaya hua hai
    const words = value.split(/[^A-Za-z]+/).filter((w) => w.length >= 3);
    if (!words.length) return true;
    const mila = words.every((w) => {
      const wl = w.toLowerCase();
      return rawHing.includes(wl) || rawWords.some((rw) => lev2(rw, wl) <= 2);
    });
    if (!mila) {
      removed.push(line.trim());
      return false; // raw me hai hi nahi → AI ne gadha → HATAO
    }
    return true;
  });

  return { text: out.join("\n"), removed };
}

// AI ne kaunsi PURI LINES hata di? (wapas jodne ke liye) + kaunse akele words badle (warning ke liye)
// Line RESTORE hogi jab uske 60%+ asli words gayab ho aur kam se kam 2 words ho
function aiMissingLines(regexCleaned, aiCleaned) {
  const aiLow = aiCleaned.toLowerCase();
  const aiWords = aiLow.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const skip = new Set(["near","pass","post","dist","city","vill","state","tahsil","tehsil","house","distrik","district","village","jila","jilla","teshi","tahshil","tehshil","distt","distic","gaon","gram","mohalla","ward","street","circle","chowk",
    // Label typos + junk jo AI theek/hata karta hai — inhe "loss" mat samjho
    "tashil","tahshil","dict","stade","stad","still","single","vpo","opp","behind","samne","near","road","marg"]);
  const isProductWord = (t) => PRODUCT_TOKEN_RE.test(t);
  const isStateLine = (s) =>
    Object.values(PIN_STATE).some((arr) => arr.some((st) => st.toLowerCase() === s.trim().toLowerCase()));
  // Gibberish/junk word? Asli Indian jagah ke naam me thik-thak vowel hote hai
  const looksGibberish = (t) => {
    const tl = t.toLowerCase();
    const vowels = (tl.match(/[aeiou]/g) || []).length;
    if (vowels === 0) return true; // RHAJGR, STADE — koi vowel nahi
    if (tl.length >= 5 && vowels / tl.length < 0.25) return true; // bahut kam vowel = gibberish
    if (/^[bcdfghjklmnpqrstvwxyz]{4,}$/i.test(t)) return true;
    return false;
  };
  const words = [];
  const lines = [];
  for (const line of regexCleaned.split("\n")) {
    if (/^COD\s/i.test(line) || /^[6-9]\d{9}$/.test(line.trim()) || /^\d{6}$/.test(line.trim()) || /^\d+g$/i.test(line.trim())) continue;
    if (isStateLine(line)) continue;
    // Line me product ka "+" pattern ho (Sohankanthi+Tevti+Galachen) to product hai — skip
    if (/\+/.test(line) && line.split("+").length >= 2) continue;
    const sig = [];
    const miss = [];
    for (const tok of line.split(/[^A-Za-z]+/)) {
      if (tok.length < 4) continue;
      const tl = tok.toLowerCase();
      if (skip.has(tl) || isProductWord(tok) || looksGibberish(tok)) continue;
      sig.push(tok);
      const mila = aiLow.includes(tl) || aiWords.some((w) => lev2(w, tl) <= 2);
      if (!mila) miss.push(tok);
    }
    if (!miss.length) continue;
    // WARNING (wapas nahi jodte): aadhi+ line gayab AUR ek BADA (6+ akshar) asli-jaisa word gaya ho
    if (sig.length >= 2 && miss.length / sig.length >= 0.5 && miss.some((t) => t.length >= 6)) {
      lines.push(line.trim());
    } else {
      for (const t of miss) {
        if (t.length >= 6) lines.push(t);
        else words.push(t);
      }
    }
  }
  return { words: [...new Set(words)], lines: [...new Set(lines)] };
}

// Hatai gayi lines ko AI output me wapas jodo — naam+phone ke THEEK BAAD (address block ke shuru me)
function restoreLines(aiCleaned, missingLines) {
  const out = aiCleaned.split("\n");
  let idx = 1;
  while (idx < out.length && /^[6-9]\d{9}$/.test(out[idx].trim())) idx++;
  out.splice(idx, 0, ...missingLines);
  return out.join("\n");
}

// Pehli line me naam ke saath address chipka hua lag raha hai?
// (4 se zyada words ya 35+ characters = mila hua, AI se alag hoga)
function naamMashed(cleanedText) {
  const first = (cleanedText.split("\n")[0] || "").trim();
  const lamba = first.split(/\s+/).length > 4 || first.length > 35;
  // v10.6: "MD mazhar uddin Naim Uddin" sirf lamba NAAM hai — usme number ya address-shabd ho tabhi mila hua
  return lamba && (/\d/.test(first) || ADDRESS_HINT_RE.test(first) || ADDRESS_HINT_DEV_RE.test(first));
}

function regexParse(rawText) {
  rawText = normalizeRaw(rawText); // saare bigde COD/phone/weight format pehle theek

  const lines = rawText.split("\n").map((l) => l.trim()).filter(Boolean);
  const out = [];

  // Footer 👤 lines se sender ke naam nikaalo (bina "From" wali naam lines hatane ke liye)
  const senderNames = [];
  for (const l of lines) {
    const m = l.match(/^👤\s*(.+?)\s*\(ID:/u);
    if (m) {
      const n = m[1].replace(/[^\p{L}\p{N}@_\s]/gu, "").trim().toLowerCase();
      if (n) senderNames.push(n);
    }
  }

  let __li = -1; // v10.10: line ka number (aage-peeche ki line dekhne ke liye)
  for (let l of lines) {
    __li++;
    // --- JUNK LINES HATAO ---
    if (/🔔|order book|@serdiya/i.test(l)) continue;                        // boilerplate
    if (/^(from|form|forum|frm|fram|frome|froam|farom|frim|hrom)\b\s*[.:\-]?\s*(?:\S|$)/i.test(l)) continue; // From X / Form.Dharmi / Forum khetaram / FROM - X / akela "From" / "Frim:X" (v10.4)
    if (/^[👤📦🚚💰]|शिपिंग|\bORD\s*#|\(ID:\s*\d+\)/iu.test(l)) continue;     // Margin bot footer
    // v10.4: Margin bot ki product line "1pis Chain" / "2pis Ring — साइज 26" / "1pis ब्रेसलेट" / "1pis ओम (FREE)".
    //        Ginti + pis/pcs se shuru line PATA nahi hoti. Address-shabd / pincode / phone ho to mat hatao.
    if (out.length > 0 && /^\d{1,3}\s*(?:pis|pcs|pc|piece|pieces|pic|pics)(?![a-z])/i.test(l) &&
        !ADDRESS_HINT_RE.test(l) && !/\d{6}/.test(l) && !/[6-9]\d{9}/.test(l)) continue;
    // v10.4: "... (FREE)" wali tohfa line (chhoti, bina address-shabd ke)
    if (out.length > 0 && /\(\s*free\s*\)\s*$/i.test(l) && l.split(/\s+/).length <= 6 &&
        !ADDRESS_HINT_RE.test(l) && !/\d{6}/.test(l)) continue;
    // v10.6: COD ke BAAD poori line bracket me ho ("( Non transparent)") — product ka note, pata nahi.
    //        Number ya address-shabd ho to mat hatao ("(Lakshay tambaku bhandar)" pata hai).
    if (out.some((x) => /^COD\s/.test(x)) && /^\(\s*[^()]{1,40}\)\s*$/.test(l) && !/\d/.test(l) &&
        l.replace(/[()]/g, " ").trim().split(/\s+/).length <= 4 &&
        !ADDRESS_HINT_RE.test(l) && !ADDRESS_HINT_DEV_RE.test(l)) continue;
    // v10.4: sirf salaam-dua line ("hello bhaiya", "hi sir") — pata nahi
    if (out.length > 0 && !/\d/.test(l) &&
        /^(?:hello|helo|hii*|hey|namaste|namaskar)(?:\s+(?:bhai|bhaiya|bhaiyya|sir|ji|dost))*\s*[!.]*$/i.test(l)) continue;
    // v10.9: '""Chain and locet ""' — quote hatao, phir neeche wale niyam dekhenge
    if (out.length > 0 && /^["'“”]+[^"'“”]*["'“”]+$/.test(l)) l = l.replace(/["'“”]/g, "").trim();
    // v10.10: dukan ke board ka vivaran ("• सेवाएं: ...", "उल्लिखित ब्रांड: Samsung, LG") — pata nahi
    if (out.length > 0 && /^[\s•●▪◦‣·*]*(?:सेवाएं|सेवाए|सेवायें|(?:उल्लिखित\s*)?ब्रांड|उल्लिखित|services?|brands?)\s*[:\-]/iu.test(l) && !/\d{6}/.test(l)) continue;
    // v10.11: "FROMVENARAM" (From naam se chipka) — COD ke baad ek hi shabd
    if (out.some((x) => /^COD\s/.test(x)) && /^(?:from|form)[a-z]{4,}\.?$/i.test(l) && !ADDRESS_HINT_RE.test(l)) continue;
    // v10.12: "Bada" / "Cada" / "Chada" (kada) / "Kathi" (kanthi) — sirf COD ke BAAD akeli line
    //          (pate me ye gaon ke naam ho sakte hai — "Bada Harsawa", "Vill Kathi" — wo nahi chhede jaate)
    if (out.some((x) => /^COD\s/.test(x)) && /^(?:\d{1,2}\s*)?(?:bada|cada|chada|kathi)\.?$/i.test(l)) continue;
    // v10.11: "Chai" (Chain ki galti) — COD ke baad akela shabd (chai ki dukan ka pata kabhi akela "Chai" nahi hota)
    if (out.some((x) => /^COD\s/.test(x)) && /^chai\.?$/i.test(l)) continue;
    // v10.13: COD ke BAAD ki chhoti note/product line — "Only 1", "Sokar", "Hard,", "SEM TO SEM", akela "C",
    //          "Maglsutr 1", "2 piz Aad". Pata COD se pehle khatam ho jata hai. Pate-shabd, rajya, pincode
    //          (is line me ya aage), phone, bada number ho to mat hatao.
    if (out.some((x) => /^COD\s/.test(x)) && (lines.slice(0, __li).some((x) => /^(?:from|form|frm|fram|forum)\b/i.test(x) || /^\d{1,4}\s*(?:g|gm|gms|gram|grams)\.?$/i.test(x)) || // sirf From/weight line ke BAAD
        // v10.14: ya COD aur "From" ke BEECH, jahan aas-paas ki lines product ki hai ("Bracelet | Chain | Buti | Chain | From ...")
        (lines.slice(__li + 1).some((x) => /^(?:from|form|frm|fram|forum)\b/i.test(x)) &&
         [lines[__li - 1], lines[__li + 1]].some((x) => x && isStrongProduct((x.split(/[\s,.:]+/)[0] || "").replace(/[^\p{L}]/gu, ""))))) &&
        !lines.slice(__li).some((x) => /\d{6}/.test(x) && !/^👤|\(ID:|\bORD\s*#/iu.test(x)) && !/\d{4,}/.test(l)) {
      const core = l.replace(/[,.;:!]+$/, "").replace(/^\d{1,2}\s*(?:piz|pis|pcs|pc|piece|peace)?\s+/i, "").replace(/\s+\d{1,2}$/, "").trim();
      const wc = core ? core.split(/\s+/).length : 0;
      if (wc >= 1 && wc <= 3 && /^[A-Za-z .&]+$/.test(core) && !ADDRESS_HINT_RE.test(core) && !looksLikePlace(core) &&
          !ALL_STATES.some((st) => st.toLowerCase() === core.toLowerCase())) continue;
    }
    // v10.13: akela "From:" ke baad AGLI line me bhejne wale ka naam ("From: | Jat Lumbharam Khot")
    if (__li > 0 && /^(?:from|form|frm|fram)\s*[.:\-]?\s*$/i.test(lines[__li - 1]) && out.some((x) => /^COD\s/.test(x)) &&
        !/\d/.test(l) && l.split(/\s+/).length <= 4 && !ADDRESS_HINT_RE.test(l)) continue;
    // v10.13: "new Chain with exange chain" — badalne (exchange) ka note
    if (out.length > 0 && /\b(?:exchange|exchang|exange|exchnge|exchenge)\b/i.test(l) && !/\d{6}/.test(l) &&
        l.split(/[\s,]+/).some((t) => isStrongProduct(t.replace(/[^\p{L}]/gu, "")))) continue;
    // v10.13: Hindi me packing/bhejne ka note ("सेंड देखकर भेजना काली डिब्बे वाली नहीं भेजना...") — COD ke baad
    if (out.some((x) => /^COD\s/.test(x)) && /[\u0900-\u097F]/.test(l) && !/\d/.test(l) &&
        /(?:भेजना|भेजें|भेजे|भेज\s*दे|भेज\s*दो|डिब्बे|डिब्बा|पैकिंग|देखकर)/u.test(l)) continue;
    // v10.13: "(Also Spelled" — nakshe/app ki adhoori line
    if (out.length > 0 && /^\(\s*also\s+(?:spelled|spelt|known)\b/i.test(l)) continue;
    // v10.11: "Selected" / "OK" / "Done" — akela bhara hua shabd, pata nahi
    if (out.length > 0 && /^(?:selected|select|ok|okay|done|confirm|confirmed)\.?$/i.test(l)) continue;
    // v10.11: "Non transparent packing 🚨" — packing ka note, pata nahi
    //          (ye note Sheet ke Note column me jata hai — packingNote() dekho)
    if (out.length > 0 && !/\d/.test(l) && l.split(/\s+/).length <= 8 && !ADDRESS_HINT_RE.test(l) &&
        (/\b(?:non[\s-]*transparent|transparent)\b/i.test(l) ||
         (out.some((x) => /^COD\s/.test(x)) && /\b(?:packing|packaging)\b/i.test(l)))) continue;
    // v10.9: "Speed post" — bhejne ka tarika, pata nahi
    if (out.length > 0 && /^speed\s*post\.?$/i.test(l)) continue;
    // v10.8: "Product: kda" / "Product - chain" — label khud bata raha hai ki ye product hai
    if (out.length > 0 && /^product\s*[:\-–—]/i.test(l) && !/\d{6}/.test(l) && !/[6-9]\d{9}/.test(l)) continue;
    // v10.8: "Chain_" / "Chain3" — product shabd ke saath chipka "_" ya ginti
    {
      const lp = l.replace(/_+$/, "").replace(/^(\p{L}+)\s*[-_]?\s*(\d{1,2})$/u, "$1").replace(/^(\d{1,2})\s*[-_]\s*(\p{L}+)$/u, "$2"); // v10.14: "2_Chain"
      if (out.length > 0 && lp !== l && isStrongProduct(lp.trim())) continue;
    }
    // v10.8: "Anything size 20" — ek shabd + size + number = product ka size, pata nahi
    if (out.length > 0 && /^\p{L}{3,15}\s+(?:size|saze)\s*[:\-]?\s*\d{1,2}$/iu.test(l) && !ADDRESS_HINT_RE.test(l)) continue;
    // Product lines — lekin PEHLI line (customer ka naam: "Bali Ram", "Rakhi Devi") kabhi nahi hategi
    // Line PAKKE product shabd se shuru ho tabhi hatao. KAMZOR shabd se shuru hone wali
    // line ("Kanti Kheri", "Mangal Kheri", "Payal Vihar") ASLI JAGAH ka naam hai —
    // use neeche wala toks-wala niyam dekhta hai.
    {
      const w1 = (l.split(/[\s,.:]+/)[0] || "").replace(/[^\p{L}\p{N}]/gu, "");
      // v10.13: comma se bane 2+ hisse jinme koi product shabd nahi ("chain purva, Narayanpur Majha, Gonda") → PATA hai
      //          ("Rani Haar, Gold plated, heavy" — rang/dhaatu/design ke shabd jagah nahi, product hi hai)
      const __ADJ = /^(?:gold|golden|silver|plated|heavy|light|fancy|premium|new|design|designer|stone|stones|white|red|black|green|pink|blue|colour|color|big|small|long|short|antique|oxidised|oxidized|kundan|pearl|moti|cz|ad|free|gift|only|with|and|for|of|the)$/i;
      var __commaPlace = /,/.test(l) && l.split(",").map((x) => x.trim()).filter((p) => /\p{L}{3}/u.test(p) &&
        !p.split(/\s+/).some((w) => PRODUCT_TOKEN_RE.test(w.replace(/[^\p{L}\p{N}]/gu, ""))) &&
        p.split(/\s+/).some((w) => w.replace(/[^\p{L}]/gu, "").length >= 3 && !__ADJ.test(w.replace(/[^\p{L}]/gu, "")))).length >= 2;
      // PAKKE product se shuru → hatao. KAMZOR se shuru → tabhi hatao jab line
      // JAGAH jaisi na lage ("Rani Hot" hatega, "Kanti Kheri" bachega).
      if (out.length > 0 && PRODUCT_LINE_RE.test(l) && !ADDRESS_HINT_RE.test(l) && !__commaPlace &&
          (isStrongProduct(w1) || !looksLikePlace(l)) &&
          !(/^nath$/i.test(w1) && l.trim().split(/\s+/).length > 1)) continue; // v10.11: "Nath Dwara" (Nathdwara shahar) — sirf akela "Nath" product hai
    }
    // कड़ा / चेन / अंगूठी jaisi Devanagari product line — lekin line me koi
    // ADDRESS-shabd ho ("चूड़ी बाजार", "माला रोड", "सेट नगर") to wo PATA hai, mat hatao.
    if (out.length > 0 && PRODUCT_DEV_RE.test(l) &&
        !ADDRESS_HINT_DEV_RE.test(l) && !ADDRESS_HINT_RE.test(l)) continue;
    // "Sohankanthi+Tevti+Galachen" jaisi + wali combo line — koi bhi hissa product ho to poori line product hai
    if (out.length > 0 && /\+/.test(l) && l.split("+").length >= 2 &&
        l.split("+").some((part) => PRODUCT_TOKEN_RE.test(part.trim()) || PRODUCT_LINE_RE.test(part.trim()))) continue;
    // "Village: Jumki" jaisi galti — label ke saath product ka naam = poori line hatao
    {
      const lv = l.match(/^(?:village|vill\.?|post\s*office|po|tehsil|tahsil|city)\s*[:\-]\s*(.+)$/i);
      if (lv && PRODUCT_TOKEN_RE.test(lv[1].trim()) && !WEAK_PRODUCT_RE.test(lv[1].trim())) continue; // v10.9: "Vill-kanti", "Tehsil:Rani" asli jagah
    }
    // "1 Chain 3 anguthi 1 kada" jaisi quantity+product lines — saare words digit/product ho aur kam se kam 1 product word ho
    // 🛡️ LABEL wali line (PO / Vill / Teh / Dist / Ward / Plot...) ASLI PATA hai —
    //    use product samajh kar kabhi mat hatao. "Tashil: Bali", "Dist Kanthi",
    //    "Vill Kada", "Teh Payal" — ye sab jagah ke naam hai, gehna nahi.
    //    (Reseller galti se "Village: Jumki" likhe — wo upar wala alag niyam pakadta hai)
    const ADDR_LABEL_RE =
      /^(?:po|vpo|v\.?\s*p\.?\s*o|post|post\s*office|vill|village|gram|gav|gaon|ganv|mu|mukam|teh|tehsil|tahsil|tashil|taluka|taluk|dist|distt|district|jila|jilla|zila|city|via|vaya|ward|plot|house|h\.?\s*no|flat|shop|room|sector|near|opp|opposite|behind)\b[\s:.\-–—]/i;
    if (out.length > 0 && !ADDR_LABEL_RE.test(l)) {
      // "1pis Mangalsutra" / "2pcs Chain" / "1pc Bali" — number aur unit JUDE hue ho to alag karo.
      // (ye sirf PEHCHAN ke liye hai — line ka asli text kabhi nahi badalta)
      // "gm/g" JAAN-BOOJH KAR bahar hai — warna weight line (75g) product samajh li jati.
      const splitGluedQty = (t) => {
        const g = t.match(/^(\d{1,3})\s*((?:pcs|pc|pec|pics|pic|piece|pis|ps|pair|nag|ng|no|inch|jodi|set)\.?)$/i);
        if (g) return [g[1], g[2]];
        // v10.10: "2Chain" / "1braslet" — ginti product shabd se chipki
        const g2 = t.match(/^(\d{1,2})(\p{L}{3,})$/u);
        if (g2 && PRODUCT_ONLY_RE.test(g2[2])) return [g2[1], g2[2]];
        // v10.13: "1.Chain" / "2.Chain" — ginti + dot + product
        const g3 = t.match(/^(\d{1,2})\.(\p{L}{3,})$/u);
        if (g3 && PRODUCT_ONLY_RE.test(g3[2])) return [g3[1], g3[2]];
        return [t];
      };
      const toks = l.split(/[\s,+()\-]+/).filter(Boolean).flatMap(splitGluedQty);
      const isProd = (t) => PRODUCT_TOKEN_RE.test(t);
      // (a) Poori line sirf product + number ho: "1 Chain 3 anguthi"
      // v10.9: "no 81" (sirf No. + number) makan number hai, product nahi
      if (toks.length && toks.some(isProd) && toks.every((t) => /^\d+$/.test(t) || isProd(t) || /^(?:&|and|aur)$/i.test(t)) && // v10.10: "1Chain 1locket & 1Bali"
          (toks.some((t) => PRODUCT_ONLY_RE.test(t)) || !toks.some((t) => /^no\.?$/i.test(t)))) continue;

      // (b) Brand/devta + product: "Balaji locate 2 Pc", "Hanuman Ji pendal", "Chain Balaji locket"
      //     Rule: line CHHOTI ho, usme product word ho, aur koi ADDRESS-shabd na ho.
      // Sirf tab hatao jab line ka BADA hissa product ho (>=50% words), warna
      // "Lamkhede mala" / "Sundar sen colony" jaise ASLI naam kat jate hai
      const prodCount = toks.filter((t) => PRODUCT_ONLY_RE.test(t) || QTY_TOKEN_RE.test(t)).length;
      const looksLikeAddress = ADDRESS_HINT_RE.test(l) || /\d{5,}/.test(l);
      // Product line ka pattern: (a) 50%+ words product ho, YA
      // (b) line PRODUCT ya brand+product se SHURU ho ("Hanuman Ji pendal", "Balaji locate")
      // "Lamkhede mala" jaise naam bache rahe — kyunki product word AAKHIR me hai
      // "NO." / "PC" jaise qty-words se line product nahi banti ("SURVEY NO. 70" safe)
      const isRealProd = (t) => PRODUCT_ONLY_RE.test(t);
      // Devta/brand ka naam + product ("Balaji Plate", "Hanuman Locket") — ye product line hai.
      // ("Balaji Mandir", "Shyam Nagar" me address-shabd hai isliye wo pehle hi safe hai)
      const DEITY = /^(balaji|hanuman|ramdev|ramdevji|shyam|khatu|krishna|ganesh|shiv|shiva|radha|sai|tirupati|bhomiya|nakoda|salasar|mata|maa|devi|baba|shree|shri|sri|ad|a\.d|gold|golden|silver|german|oxidised|oxidized|brass|copper|cz|kundan|meena|antique|forming|victorian|matt|matte|plated|fancy|premium|heavy|light|rose|rosegold)$/i;
      // "Balaji Locate 2 Pc" / "Hanuman Ji Pendal" jaisi line = devta/brand + product + qty.
      // Aisi line me HAR shabd ya to devta/brand ho, ya product, ya ginti —
      // tabhi wo product line hai.
      //
      // ⚠️ PEHLE sirf itna tha ki "koi bhi product shabd baad me aa jaye" to line udd jati thi.
      //    Usse "Netarhat Awasiya Vidyalay 5th Set" jaisa ASLI PATA kat gaya tha
      //    (sirf "Set" ki wajah se). Ab baaki shabd bhi dekhe jate hai.
      const harmless = (t) =>
        isRealProd(t) || QTY_TOKEN_RE.test(t) || DEITY.test(t) ||
        /^(?:ji|wala|wali|ka|ki|ke|aur|and|\+|&)$/i.test(t) ||
        /^\d+(?:st|nd|rd|th)?$/i.test(t) || /^\d+g$/i.test(t); // "Adda 110g" ka weight
      // Do PAAS-PAAS ke shabd JOD kar product ban jaye → wo product line hai.
      //   "Sohan Kanthi" → sohankanthi | "Mangal Sutra" → mangalsutra
      //   "Gala Chen" → galachen       | "Nose Pin" → nosepin
      // ("Kanti Kheri" → kantikheri — vocabulary me nahi, isliye JAGAH hi rahegi)
      const joinedProduct = toks.some(
        (t, i) => i + 1 < toks.length && isStrongProduct(t + toks[i + 1])
      );
      const startsProduct =
        joinedProduct ||
        // PAKKE product se shuru ("Chain Balaji locket")
        isStrongProduct(toks[0]) ||
        // AKELA product shabd ("Chain", "Adda", "Set")
        (toks.length === 1 && isRealProd(toks[0])) ||
        // PAKKA product shabd kahi bhi (chain, jhumar, anguthi...) → line product hai
        (toks.length >= 2 && toks.slice(1).some(isStrongProduct)) ||
        // KAMZOR shabd (set, mala, har...) → tabhi product jab BAAKI sab shabd bhi
        // devta/brand/ginti ho. Warna "Netarhat Awasiya Vidyalay 5th Set" bach jaye.
        (toks.length >= 2 && toks.some(isRealProd) && toks.every(harmless));
      const mostlyProduct = toks.length > 0 && (prodCount / toks.length > 0.5 || startsProduct);
      if (mostlyProduct && !looksLikeAddress && toks.length <= 5 && !__commaPlace) continue;
    }
    // Size / quantity lines: "Size 24", "24 size", "22 no", "Ring size 26", "Size 24 26", "Size......"
    if (out.length > 0 && /^(?:size|saze)\s*[:.\-]*\s*[\d,.\s]*$/i.test(l)) continue;
    // "Free Gift – Gold Plated Heart Pendant with Stones" — ye TOHFA/offer ki
    // line hai, PATA nahi. Dhyan rahe: akela "Gift" DUKAAN ke naam me bhi aata
    // hai ("Gupta Gift House"), isliye sirf SAAF offer-shabd se shuru hone par
    // hi hatate hai — warna asli dukaan ka naam kat jata.
    if (out.length > 0 &&
        /^(?:free\s*gift\b|free\s*item\b|complimentary\b|gift\s*item\b|muft\b|mufat\b|gift\s*[-–—:])/i.test(l))
      continue;

    // "Size (dono hath ka pic bheja hai)" / "Ring size - baad me bataunga" —
    // size ke saath reseller ka NOTE. Line "size" se shuru ho, usme koi
    // address-shabd / pincode / phone na ho → poori line HATAO.
    if (out.length > 0 && /^(?:ring\s*|chain\s*|anguthi\s*|bali\s*)?(?:size|saze)\b/i.test(l) &&
        !ADDRESS_HINT_RE.test(l) && !/\d{6}/.test(l) && !/[6-9]\d{9}/.test(l)) continue;
    if (out.length > 0 && /^\d{1,3}(?:\.\d{1,2})?\s*(?:size|saze|no\.?|number|[il]nch|nag|ng|pcs|pc|pec|pics|pic|piece|pis|ps|pair|jodi)\.?$/i.test(l)) continue;
    if (out.length > 0 && /^(?:\d+\s*)?(?:ring|chain|anguthi|bali)\s*(?:size|saze)\s*[\d,\s]*$/i.test(l)) continue;
    if (out.length > 0 && /^gm\.?$/i.test(l)) continue; // akela "Gm" bina number ke
    if (out.length > 0 && /^\d{1,2}(?:\.\d{1,2})?\s*(?:inches|inch|inc)\.?$/i.test(l)) continue; // v10.12: "7.5 Inches" (bracelet ka size)

    // AI ke banaye "Not Available"/"N/A" placeholder — aisi line poori HATAO
    if (/\b(not\s*available)\b/i.test(l) && l.split(/\s+/).length <= 4) continue;
    if (/^\s*(n\/?a|nil|none)\.?\s*$/i.test(l)) continue;
    if (/^[a-z\s]+:\s*(n\/?a|nil|none|-+)\.?\s*$/i.test(l)) continue;

    // --- RESELLER KA NOTE / COMMENT hatao (address ka hissa nahi) ---
    //     "रिसेलर ने एड्रेस सुधारा", "Riselar Ne Edres Sudhara", "address change",
    //     "sahi address", "dubara bheja", "update address", "correction" waghera
    {
      const noteWords = /(risel[ae]r|reseller|address|adress|edres|adres|एड्रेस|पता)/i;
      const noteAction = /\b(sudhara|sudhar|sudhaar|thik|theek|sahi|change|chenj|correction|correct|update|apdet|updet|dubara|dobara|dubaara|badla|badal|naya|new|galat|wrong|purana|old|resend|repeat|note|dhyan)\b|(सुधार|सही|बदल|गलत|दुबारा|दोबारा|नया|पुराना|चेंज|अपडेट|ध्यान|नोट)/i;
      // 🛡️ Line me ASLI address-shabd ho (Near/Enclave/University/Road...) to ye note NAHI hai.
      //    "new/naya/old/purana/main" pehle hata kar jaancho — warna "Near New Amity University"
      //    jaisi asli line "naya address" samjhi ja rahi thi.
      const probe = l.replace(/\b(new|naya|nayi|old|purana|purani|main|address|adress|edres|adres)\b/gi, " ");
      const hasRealAddress = ADDRESS_HINT_RE.test(probe);
      if (out.length > 0 && !hasRealAddress && !/\d{6}/.test(l) && !/[6-9]\d{9}/.test(l) &&
          l.split(/\s+/).length <= 8 && noteWords.test(l) && noteAction.test(l)) continue;
    }

    // Baat-cheet / chat lines ("Hum dalna bhai", "ye bhej do") — bina digit, chhoti line, order-words ke saath
    // (address-shabd wali line KABHI chat nahi mani jayegi — "Dalna Wali Gali" safe)
    if (!/\d/.test(l) && l.split(/\s+/).length <= 5 && !ADDRESS_HINT_RE.test(l) &&
        /\b(dalna|daal\s*d|dal\s*d|bhejna|bhej\s*d(o|ena|iya)?|bheja|bhejen|bhejiye|bhejo|likhkar|jod\s*d|kar\s*d(o|ena)|likh\s*d|thanks?|thank\s*you|shukriya|dhanyawad|jaldi|dubara|dobara|dubaara|phir\s*se|fir\s*se)\b/i.test(l)) continue;
    if (/^(ring\s*)?size\s*[:\-]?\s*\d+/i.test(l)) continue;                 // "Size 24" / "Ring size 22"

    // --- Jaane-pehchane SENDER (Udaram Siyag, Ramaram...) bina "From" ke bhi hatao ---
    if (out.length > 0 && isKnownSender(l)) continue;
    // --- Akela chhota number (20, 22 = size/qty) — pincode/phone nahi, to hatao ---
    // v10.4: phone ke THEEK BAAD wala chhota number makan/plot number hai ("125", "75") — rakho
    // v10.10: "H S / 72 / Kalewadi Main Rd" — do PATE ki lines ke beech ka number makan number hai, rakho
    const __nx = (lines[__li + 1] || "").trim();
    const __between = out.length > 1 && /\p{L}/u.test(out[out.length - 1]) && !/^COD\b/i.test(out[out.length - 1]) &&
      /\p{L}{3}/u.test(__nx) && !/\d{6}/.test(__nx) && !/^(?:cod|from|form)\b/i.test(__nx) &&
      !PRODUCT_LINE_RE.test(__nx) && !PRODUCT_DEV_RE.test(__nx) && (ADDRESS_HINT_RE.test(__nx) || ADDRESS_HINT_DEV_RE.test(__nx));
    if (out.length > 0 && /^\d{1,3}$/.test(l) && !/^[6-9]\d{9}$/.test(out[out.length - 1]) && !__between) continue;

    // --- Sender ka naam bina "From" ke likha ho to hatao (pehli line = customer, use kabhi mat hatao) ---
    if (out.length > 0 && !/\d/.test(l)) {
      const norm = l.replace(/[^\p{L}\p{N}@_\s]/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
      if (norm && senderNames.some((n) => n === norm || (norm.length > 5 && n.includes(norm)))) continue;
      // v10.11: "Dudaram legha" (footer: "Dudaram Dudaram") — COD ke baad, pehla shabd footer ke naam ka shabd
      const w0 = norm.split(" ")[0] || "";
      if (out.some((x) => /^COD\s/.test(x)) && norm.split(" ").length <= 3 && w0.length >= 5 && !ADDRESS_HINT_RE.test(l) &&
          senderNames.some((n) => n.split(" ").includes(w0))) continue;
    }

    // --- "ADDRESS:" jaisa prefix hatao (baaki labels PO:/Post:/Dist:/CITY: rakho) ---
    l = l.replace(/^(?:address|adress|addres|add)\s*[;:\-–—]\s*/i, "");
    // v10.11: "Pura address ..." / "Address old AB road" / "AD-AIIMS ROAD" / "22/207 address"
    l = l.replace(/^(?:pura|poora|pure|full|complete)\s+(?:address|adress|pata)\s*[:\-–—]?\s*/i, "");
    if (out.length > 0) l = l.replace(/^(?:address|adress)\s+(?=\p{L}{2})/iu, "");
    if (out.length > 0) l = l.replace(/^ad\s*[-:]\s*(?=\p{L}{2})/iu, "");
    if (out.length > 0 && /\d/.test(l)) l = l.replace(/\s+(?:address|adress)\s*$/i, "");
    // v10.11: "SHOP NAME: X" / "Company Name X" → sirf naam
    //          (bina colon wala "Shop Name Shri Jagdamba, ..." JAISA HAI — label hatne par naam aage nakal samajh kar kat jata tha)
    if (out.length > 0) l = l.replace(/^(?:(?:shop|firm|company|dukan|dukaan)\s*name\s*[:\-–—]\s*|company\s+name\s+)(?=\p{L})/iu, "");
    // v10.11: typo labels — "STAD PUNJAB" → STATE, "DEST PATNA" → DIST, "P/0:" → PO:, "Po..Amravati" → PO
    if (out.length > 0) l = l.replace(/^stad\b/i, (m) => (m === m.toUpperCase() ? "STATE" : "State"));
    if (out.length > 0) l = l.replace(/^dest\b/i, (m) => (m === m.toUpperCase() ? "DIST" : "Dist"));
    if (out.length > 0) l = l.replace(/^p\s*\/\s*0\s*[:\-–—]?\s*(?=\p{L})/iu, "PO: ");
    if (out.length > 0) l = l.replace(/^p\.?\s*o\.{2,}\s*(?=\p{L})/iu, "PO ");
    // v10.13: dot wale label — "Post... Sahapur" / "Vill.... Sahapur" / "D. T..... Malda" / "Landmark...sahapur"
    if (out.length > 0) {
      l = l.replace(/^post\s*\.{2,}\s*(?=\p{L})/iu, "PO ");
      l = l.replace(/^vill(?:age)?\s*\.{2,}\s*(?=\p{L})/iu, "Vill ");
      l = l.replace(/^(?:d\s*\.\s*t|dist(?:rict)?|distt)\s*\.{2,}\s*(?=\p{L})/iu, "Dist ");
      l = l.replace(/^land\s*mark\s*\.{2,}\s*(?=\p{L})/iu, "Near ");
      l = l.replace(/\b(office)\1\b/gi, "$1"); // "Post officeoffice"
      // "Post Office Not mentioned, Near..." → khali label hatao
      l = l.replace(/\b(?:post\s*office|p\.?\s*o\.?)\s*[:\-–—]?\s*not\s+(?:mentioned|available|known)\b\s*,?\s*/i, "");
      // "Office: Diwa S.O" → "PO Diwa S.O" (sirf jab S.O/B.O/H.O likha ho)
      l = l.replace(/^[Oo][Ff][Ff][Ii][Cc][Ee]\s*[:\-–—]\s*(?=[^,]*\b(?:[SBHGsbhg]\.\s*[Oo]\b|[SBHG]O\b))/, "PO "); // "S.O" ya bada "SO" hi (chhota "Go Green" nahi)
      // "A JAIEGA HAM LE LENGE BELAUNCHA" — baat-cheet ka hissa hatao, jagah rakho
      l = l.replace(/^(?:(?:a|aa)\s+ja(?:i|ye|e)?ga\s+)?(?:ham|hum)\s+le\s+len?ge\s+(?=\p{L}{3})/iu, "");
    }
    // v10.11: "डाक घर): davkharnagar" (aadha bracket wala label) → "PO davkharnagar"
    l = l.replace(/^डाक\s*घर\s*\)?\s*[:\-–—]\s*/u, "PO ");
    // v10.11: "HOUSE NUMBER IS SECTON A" → "SECTON A"
    l = l.replace(/\b(?:house|h)\s*(?:number|no\.?)\s+(?:is|hai)\s+(?=\p{L})/iu, "");
    // v10.11: "Rajasthanराजस्थान" — wahi shabd Hindi me chipka → Hindi wala hatao
    //          (dono ke vyanjan ek jaise ho tabhi — "Rampurरामगढ़" jaise alag naam mat chhedo)
    {
      const sk = (t) => t.toLowerCase().replace(/[^a-z]/g, "").replace(/[aeiouyh]/g, "").replace(/w/g, "v").replace(/(.)\1+/g, "$1");
      const lw = l.split(/[^A-Za-z]+/).filter((x) => x.length >= 4).map(sk); // v10.14: "Devaram Dewasiदेवाराम" — Hindi wala line ke kisi bhi angrezi shabd jaisa
      l = l.replace(/([A-Za-z]{4,})([\u0900-\u097F]{3,})/g, (m, a, b) => (sk(devToHinglish(b)) === sk(a) || lw.includes(sk(devToHinglish(b))) ? a : m));
    }
    // v10.14: form ke jude label — "Building/Society: Misty Valley" / "Street/Area: ..." / "House/Chawl: ..." / "Colony: Devi Colony"
    if (out.length > 0) {
      l = l.replace(/^(?:(?:building|bldg|street|road|colony|society|chawl)(?:\s*\/\s*(?:society|soc|area|chawl|flat|locality|colony|street|building|apartment))?|(?:house|flat)\s*\/\s*(?:chawl|flat|building|apartment|society|area))\s*:\s*(?=\S)/i, ""); // "House: 12" jaisa (number wala) mat chhedo
      l = l.replace(/^village\s*\/\s*(?:area|city|town|locality)\s*:\s*(?=\S)/i, "Vill ");
    }
    // v10.12: "*District* Amravati" (WhatsApp bold) → "District Amravati"
    l = l.replace(/\*+(\p{L}[\p{L}\s.]{0,30}?)\*+/gu, "$1");
    // v10.12: form ke khali shabd — "AREA, house no society name shree nath..." / "Vill:Landmark: Sector 14"
    if (out.length > 0) l = l.replace(/^(?:area\s*,\s*)?house\s*(?:no\.?|number)?\s*,?\s*society\s*name\s*[:\-–—]?\s*(?=\p{L})/iu, "");
    if (out.length > 0) l = l.replace(/^(?:vill(?:age)?\s*[:\-–—]\s*)landmark\s*[:\-–—]\s*(?=\S)/i, "");
    // v10.10: "Address.Ansoya" / "पता - नरम" / "• पता: 3240" / "http://H.No. 201"
    l = l.replace(/^[\s•●▪◦‣·*]+/u, "");
    l = l.replace(/^(?:address|adress|addres)\s*\.\s*(?=\p{L})/iu, "");
    l = l.replace(/^पता\s*[:\-–—]?\s*/u, "");
    l = l.replace(/^https?:\/\/(?=\S)/i, "");
    l = l.replace(/\s*\(\s*डाक\s*घर\s*\)/gu, "");
    l = l.replace(/गा[ंँ]व\s*का\s*नाम\s*[:\-–—]?\s*/gu, "Vill ");
    // v10.14: "Post Office (Surangani ):" → "PO Surangani" (Hindi ke "गांव :" / "जिला:" label devToHinglish me)
    l = l.replace(/^post\s*office\s*\(\s*([^()]*?\p{L}[^()]*?)\s*\)\s*[:\-–—]?\s*$/iu, "PO $1");
    l = l.replace(/\s*\([^()]*(?:लोगो|logo)[^()]*\)/giu, "");
    // ("State Bank of India" / "Gateway of India" — "of India" naam ka hissa hai, mat chhedo)
    if (out.length > 0 && /\p{L}{3}.*[,\s]India\s*$/iu.test(l) && !/\bof\s+India\s*$/i.test(l)) l = l.replace(/[,\s]+India\s*$/i, "");
    if (out.length > 0) l = l.replace(/,\s*India\s*,/gi, ",");
    if (out.length > 0) l = l.replace(/^add\s+(?=\p{L}{3})/iu, ""); // "Add paroria Samastipur" → label hatao
    if (out.length > 0 && /\($/.test(l.trim())) l = l.replace(/\s*\(\s*$/, "");
    if (out.length > 0 && /\)\s*$/.test(l) && !l.includes("(")) l = l.replace(/\s*\)\s*$/, "");

    // --- "Naam / Name / नाम / नेम" label naam ki line se hatao ("Naam khuman Singh" → "khuman Singh") ---
    l = l.replace(/^(naam|name|नाम|नेम)\s*(?:[.:\-–—]\s*|\s+)(?=\S)/i, ""); // v10.11: "Name:gangadyal" bhi

    // --- Pincode line: "Pin code" / "PIN COAD" / "Pin cold" / "Pin -" / "PIN:" / "पिन कोड" → sirf "581329" ---
    // Sirf ASLI pincode-label: pin / pincode / pin code / pin coad / pin cold / pin kod / पिन कोड
    // (pehle "p[i1]n[a-z\s.]*" tha jo "PATHANKOT" jaise shahar bhi kha jata tha)
    const pinM = l.match(/^(?:p[i1]n\.?(?:\s*(?:code|coad|cold|kod|cod|no\.?|number)){0,2}|post\s*code|zip\s*code|पिन\s*कोड|पिन)\s*[:\-–—_]?\s*(?:(?:hai|he)\s+)?(\d{6})\s*$/i); // v10.13: "pin code number", "postcode" // v10.11: "Pin code hai 758030"
    if (pinM) { out.push(pinM[1]); continue; }
    if (/^(?:p[i1]n\.?(?:\s*(?:code|coad|cold|kod|cod|no\.?|number)){0,2}|post\s*code|zip\s*code|पिन\s*कोड|पिन)\s*[:\-–—_.]?\s*$/i.test(l)) continue; // khali "Pin code" label

    // --- COD normalize: COD/Payment/Pement/Amount... sab "COD ..." banenge ---
    const codM = l.match(new RegExp(`^(?:${COD_WORDS})(?![A-Za-z])\\s*[.:\\-–—]?\\s*(.+)$`, "i"));
    if (codM && /\d/.test(codM[1])) {
      const wtLike = codM[1].trim().match(/^(\d+)\s*g(rams?|ms?|ram)?\.?$/i);
      if (wtLike) { out.push(wtLike[1] + "g"); continue; } // "Total 75g" = weight, COD nahi
      let c = codM[1].trim().replace(/^=\s*/, "");
      // "1800-100-1700" jaisi typo: agar A-B=C sahi baithta hai to aakhri dash ko "=" banao
      const t = c.match(/^([\d,]+)\s*-\s*([\d,]+)\s*-\s*([\d,]+)\s*$/);
      if (t) {
        const a = parseInt(t[1].replace(/,/g, "")), b = parseInt(t[2].replace(/,/g, "")), cc = parseInt(t[3].replace(/,/g, ""));
        if (a - b === cc) c = `${t[1]}-${t[2]}=${t[3]}`;
      }
      out.push("COD " + c);
      continue;
    }

    // --- Phone lines: 10-digit, ya 91/0 prefix wale 11-12 digit (919828261505 → 9828261505) ---
    const PHONE_RE = /(?<!\d)(?:\+?91[\s\-]?|0)?[6-9]\d{9}(?!\d)/g;
    const rawNums = l.match(PHONE_RE);
    const nums = rawNums ? [...new Set(rawNums.map((n) => n.replace(/\D/g, "").slice(-10)))] : null;
    if (nums && l.replace(PHONE_RE, "").replace(/[\s\/,\-+()]/g, "") === "") {
      out.push(...nums);
      continue;
    }
    if (nums) {
      // Mixed line (jaise "9950535752 Omprakash ...") — phone alag line pe, baaki text apni jagah
      const rest = l.replace(PHONE_RE, "").replace(/\s{2,}/g, " ").replace(/^[\s,\-–—=+]+|[\s,\-–—=+]+$/g, ""); // v10.10: "9009731445=7869878843" ka "=" bhi
      out.push(...nums);
      if (rest && /[\p{L}\p{N}]/u.test(rest) && // v10.4: akela "." line mat banao
          !/^(?:alternate|alternative|alt|other|mobile|mob|mo|m|ph|phone|contact|whatsapp|wp|call|no|number)\.?\s*(?:no\.?|number|mobile)?\.?\s*[:.\-–—]*$/i.test(rest)) out.push(rest); // v10.11: "Alternate:" / "M:" label
      continue;
    }

    // --- Weight normalize: "75GM" / "100gm" / "75 grams" / "75 G" → "75g" ---
    const wt = l.match(/^(\d+)\s*g(rams?|ms?|ram)?\.?$/i);
    if (wt) { out.push(wt[1] + "g"); continue; }

    // --- LABEL-WORD SAFAI (aapki Apps Script wali) — push se pehle ---
    // Emoji hatao (footer filter upar ho chuka, isliye 👤📦 detection safe hai)
    l = l.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "");
    // Line ki shuruat ke labels: Address/Add/Contact/Alternative/Mo./Ph./Mobile/Phone...
    l = l.replace(/^(add|contact|alternative|mo\.?|ph\.?|mobile|phone|मोबाइल|मो|नंबर)\s*[.:\-–—,]\s*/i, "");
    l = l.replace(/^(?:ddress|adress|addres|addrs)\b\s*[.:\-–—,]?\s*/i, ""); // v10.9: "DDRESS:" typo
    l = l.replace(/\s*\(\s*verify[^()]*\)/gi, ""); // v10.9: "(verify local branch)"
    l = l.replace(/\b(?:nombar|nambar|numbar|nmbr)\b/gi, "number"); // v10.9: "House nombar..113"
    if (out.length > 0) l = l.replace(/\s+\.(?=\p{L})/gu, ". "); // v10.9: ".po .Rounta" → ". po. Rounta" (naam ko mat chhedo)
    // Akela khada label word kahi bhi ho to hatao: pin/code/phone/mobile (Pinki jaise naam safe)
    l = l.replace(/\b(post\s*code|zip\s*code|pin\s*cod[e]?|pincode|pin|(?<!plus\s{0,2})code|phone)\b|\bmobile\s*(?=[:.\-]|\s*\d)/gi, " "); // v10.13: "postcode"; "PLUS CODE" (nakshe ka) rakho
    // v10.8: "सागर मोबाइल" दुकान का नाम है — मोबाइल/मोब सिर्फ तब हटाओ जब आगे फ़ोन नंबर हो.
    //        "टॉवर नंबर 3" → "टॉवर No. 3" (छोटा नंबर = मकान/फ्लैट नंबर, बचाओ)
    // v10.8: sirf "मोबाइल नंबर" / "मोबाइल:" wali label-line (number agli line pe) → poori line khali
    l = l.replace(/^\s*(?:मोबाइल|मोब)\s*(?:नंबर|नं\.?)?\s*[:.\-]?\s*$/u, "");
    l = l.replace(/(?<![\p{L}])(पिन|पीन)(?![\p{L}])/gu, " ");
    l = l.replace(/(?<![\p{L}])(मोबाइल|मोब)(?![\p{L}])(?=\s*(?:नंबर|नं\.?|no\.?)?\s*[:.\-]?\s*\d)/giu, " ");
    l = l.replace(/(?<![\p{L}])(?:नंबर|नं\.?)\s*(एक|दो|तीन|चार|पांच|पाँच)(?![\p{L}\p{M}])/gu, (m, n) => "No. " + ({ "एक": 1, "दो": 2, "तीन": 3, "चार": 4, "पांच": 5, "पाँच": 5 })[n]); // v10.13: "नंबर एक" → "No. 1"
    l = l.replace(/(?<![\p{L}])नंबर(?![\p{L}])(?=\s*[:.\-]?\s*\d{1,5}(?!\d))/gu, "No.");
    l = l.replace(/(?<![\p{L}])नंबर(?![\p{L}])/gu, " ");
    // number/num → No., aur khali "No." (bina digit) hatao
    l = l.replace(/\b(number|num)\b/gi, "No.");
    // "No." tabhi hatao jab uske aage koi number NA ho.
    // "House No.:32" / "Plot No. - 5" / "Shop No:12" — sab me No. bacha rehna chahiye
    l = l.replace(/\bNo\b\.?/gi, (m, off, whole) =>
      /^\s*[:\-–—.,]*\s*\S*\d/.test(whole.slice(off + m.length)) || /\d\s*$/.test(whole.slice(0, off)) ||
      (m === "No" && /\b(?:near|nr|opp|opposite|behind)\s+$/i.test(whole.slice(0, off)) && /^\s+[A-Z]/.test(whole.slice(off + m.length))) ? m : " " // v10.11: "Near No Limit gym" (naam); v10.7: "OR-410", "W/3H/35" bhi number hai; v10.10: "7 no gali" bhi
    );
    l = l.replace(/\b(No\.?)\s*:\s*-\s*(?=\S*\d)/gi, "$1 "); // v10.13: "H.No.:- 1-1TN/76" → "H.No. 1-1TN/76"
    // v10.12: "Flat No.: Tower C" — No. hatne ke baad "Flat : Tower C" bachta tha
    l = l.replace(/\b(flat|house|plot|shop|room|ward|block|building|bldg|door|gali|street)\s+[:\-–—]\s*(?=\p{L})/giu, "$1 ");
    // Extra spaces / shuru-aakhir ke symbols saaf karo
    l = l.replace(/\s{2,}/g, " ").replace(/^[\s,.:\-–—]+/g, "");
    // Aakhir ki safai — lekin "S.O." / "B.O." / "H.O." ka dot mat chheeno
    if (!/\b[SBHG]\.\s*O\.$/i.test(l)) l = l.replace(/[\s,.:\-–—]+$/g, "");
    else l = l.replace(/[\s,:\-–—]+$/g, "");
    l = l.trim();
    if (!l) continue;

    // --- Baaki lines JAISI HAI WAISI rakho (original order, labels ke saath) ---
    out.push(l);
  }

  // --- JUNK SAFAI (conservative — sirf pakke junk, asli address kabhi nahi) ---
  {
    const seen = new Set();
    const cleaned2 = [];
    for (let i = 0; i < out.length; i++) {
      let l = out[i];
      const isName = i === 0;

      // 1) B.O / S.O / H.O — ye India Post ka ASLI hissa hai, isliye JAISA HAI WAISA RAHEGA.
      //    "Arniyali B.O", "Dhorimanna S.O", "Moga H.O" — kuch nahi kata jayega.

      // 2) Bilkul chhoti gibberish line (<=4 akshar, koi asli shabd nahi): "Aad", "Kanti" jaisi
      //    SIRF tab hataao jab wo akeli ho aur address structure me fit na baithe
      //    (Note: ye risky hai, isliye sirf 2-3 akshar wali pure-alpha line jo COD/pin/phone ke aas-paas ho)

      // v10.11: "Uttar Pradesh Uttar Pradesh" / "Rewa, Rewa Madhya Pradesh" — turant dohraya shabd (sirf angrezi)
      //     ("New Delhi, Delhi" — pehla "Delhi" bade naam ka hissa hai aur doosra rajya, use mat chhedo)
      if (!isName) l = l.replace(/(?<![A-Za-z])([A-Za-z]{3,}(?:\s+[A-Za-z]{2,}){0,2})[\s,]+\1(?![A-Za-z])/gi, (m, w, off, whole) =>
        (/[A-Za-z]\s+$/.test(whole.slice(0, off)) && /,/.test(m) && ALL_STATES.some((st) => st.toLowerCase() === w.toLowerCase())) ||
        (!/\s/.test(w) && ADDRESS_HINT_RE.test(w)) ? m : w); // "Wali Gali, Gali No 15" — akela pate-shabd (gali/road/nagar) mat jodo
      // 2b) EK HI LINE ke andar wahi shabd baar-baar: "Indore, Indore, Indore" -> "Indore"
      //     (label ke baad wala hissa hi dekha jata hai, taaki "PO: Sonipat" safe rahe)
      if (!isName && /[,\/]/.test(l)) {
        const labelM = l.match(/^([^:]{1,18}:\s*)/); // "Village: " jaisa label alag rakho
        const prefix = labelM ? labelM[1] : "";
        const body = l.slice(prefix.length);
        // v10.4: har hissa apne ASLI separator ("," ya "/") ke saath yaad rakho
        const pieces = body.split(/(\s*[,\/]\s*)/);
        const parts = [], seps = [];
        for (let pi2 = 0; pi2 < pieces.length; pi2 += 2) {
          if (!pieces[pi2] || !pieces[pi2].trim()) continue;
          parts.push(pieces[pi2]);
          seps.push(pi2 > 0 && /\//.test(pieces[pi2 - 1]) ? "/" : ", ");
        }
        // Devanagari hissa pehle Hinglish banao — warna "इंदौर, इंदौर, इंदौर" ki key
        // KHALI ban jati thi aur ek bhi duplicate nahi hatta tha.
        const normP = (x) => devToHinglish(x.trim()).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const hasDev = /[ऀ-ॿ]/.test(body);
        // LABEL-shabd: "मु, पो, गुलगांव" me "पो" ke baad wala naam POST OFFICE ka hai —
        // aapka niyam: post/jila LIKHA ho to wo naam kabhi nahi hatega, chahe upar aa chuka ho.
        const LABEL_ONLY = /^(?:mu|mukam|muqam|po|post|vpo|vill|village|gram|ganv|gaon|teh|tehsil|tahsil|taluka|dist|distt|district|jila|jilla|city|ps|via|vaya|near|opp|state)$/;
        const isLabelPart = (x) => {
          const n = normP(x);
          return !!n && n.split(" ").every((w) => LABEL_ONLY.test(w));
        };
        const seenP = new Set();
        const seenTok = new Set(); // ab tak aaye saare shabd
        const keepIdx = new Set(); // v10.4: kaunsa hissa (index) bacha
        const keepPart = (x, pi) => {
          const k = normP(x);
          if (!k) return true;
          // v10.7: "2/7A/2" jaise makan no. ka hissa kabhi nahi hatega
          if (/\d/.test(k) && (seps[pi] === "/" || seps[pi + 1] === "/")) return true;
          // Pichla hissa sirf label ho ("...मु, पो, गुलगांव") → ye naam LABELLED hai, mat hatao
          if (pi > 0 && isLabelPart(parts[pi - 1])) {
            k.split(" ").filter(Boolean).forEach((w) => seenTok.add(w));
            return true;
          }
          const flat = k.replace(/\s+/g, "");
          if (seenP.has(flat)) return false; // bilkul wahi part dobara
          const tk = k.split(" ").filter(Boolean);
          // Mixed-script app-tail: "...जिला जालौर राजस्थान, Jalor, Rajasthan"
          // AKELE shabd wala part jo pehle aa chuke shabd ka hi dusra spelling ho → hatao.
          // (sirf Devanagari-wali line pe, kyunki ek hi script me upar wala exact match kaafi hai)
          // Hindi→English spelling ka fark lagbhag poora SWAR (vowel) ka hota hai —
          // "जालौर" = Jalaur/Jalor, "सांचौर" = Sanchaur/Sanchore — isliye vyanjan (consonant)
          // ka dhaancha milao. Isse "Barmer vs Balotra" jaise ALAG naam kabhi nahi milenge.
          // (edit-distance JAAN-BOOJH KAR nahi — "Jaipur vs Jaitpur" ek-akshar door hai
          //  par ALAG jagah hai; vyanjan ka dhaancha ise sahi-sahi alag rakhta hai)
          const skel = (t) => t.replace(/[aeiou]/g, "").replace(/w/g, "v");
          const sameWord = (t) =>
            t === tk[0] ||
            (t.length >= 5 && tk[0].length >= 5 &&
              skel(t).length >= 3 && skel(t) === skel(tk[0]));
          if (hasDev && tk.length === 1 && tk[0].length >= 5 && [...seenTok].some(sameWord)) return false;
          seenP.add(flat);
          tk.forEach((t) => seenTok.add(t));
          return true;
        };
        const uniq = parts.filter((x, pi) => { const r = keepPart(x, pi); if (r) keepIdx.add(pi); return r; });
        if (uniq.length !== parts.length) {
          let joined = "";
          parts.forEach((x, pi) => { if (keepIdx.has(pi)) joined += (joined ? seps[pi] : "") + x; });
          l = (prefix + joined).trim();
        }
      }

      // 3) Duplicate line (bilkul same, case-insensitive)
      const key = l.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!isName && key && seen.has(key)) continue;
      seen.add(key);

      cleaned2.push(l);
    }
    out.length = 0;
    out.push(...cleaned2);
  }

  // --- Standalone pincode line nahi hai to line ke ANDAR chhipa pincode nikaalo ---
  // (jaise "...Punjab 144514", "CITY: JAISALMER-345021", "Patna - 800020,")
  if (!out.some((l) => /^\d{6}$/.test(l))) {
    for (let i = 0; i < out.length; i++) {
      const l = out[i];
      if (/^COD\s/.test(l) || /^\d+g$/.test(l)) continue;
      const m = l.replace(/[6-9]\d{9}/g, "").match(/(?<!\d)(\d{6})(?!\d)/);
      if (m) {
        let cleaned = l
          .replace(new RegExp("(?<!\\d)" + m[1] + "(?!\\d)(?:[ \\t]*[-–—][ \\t]+(?=\\p{L}))?", "u"), " ") // v10.14: "Kotda 344001 - Rajasthan" ka "- " bhi
          .replace(/\s*[-–—=]\s*([,.]|$)/g, "$1") // v10.13: "Bareilly=243123" ka "=" bhi
          .replace(/,\s*[-–—]\s+/g, ", ") // v10.4: "Koderma, - Jharkhand" → "Koderma, Jharkhand"
          .replace(/[,:\s\-–—]+$/g, "")
          .replace(/^[,:\s\-–—=]+/, "") // v10.14: "345027 - Rajasthan" ka bacha "- "
          .replace(/\s{2,}/g, " ")
          .trim();
        if (cleaned) out.splice(i, 1, cleaned, m[1]);
        else out.splice(i, 1, m[1]);
        break;
      }
    }
  }

  // v10.8: "Pin 586128, Santosh tractar" → label hatne ke baad line ki SHURUAT me wahi
  //        pincode bach jata tha. Alag pincode line ho to shuru wala nakal hatao.
  {
    const pinL = out.find((l) => /^\d{6}$/.test(l));
    if (pinL) {
      for (let i = 1; i < out.length; i++) {
        const m = out[i].match(/^(\d{6})\s*[,\-–—]?\s+(\S.*)$/);
        if (m && m[1] === pinL && /\p{L}/u.test(m[2])) out[i] = m[2].trim();
        // v10.9: line ke BEECH ya AAKHIR me bhi wahi pincode ("...Rajasthan 341025, Birloka")
        else if (out[i] !== pinL && /\p{L}/u.test(out[i]) && new RegExp("(?<!\\d)" + pinL.split("").join(" ?") + "(?!\\d)").test(out[i]) && !/^COD\b/i.test(out[i])) { // v10.13: "Mumbai 4000 11" (space wala pin) bhi
          const c = out[i].replace(new RegExp("\\s*[,\\-–—=:]?\\s*(?<!\\d)" + pinL.split("").join(" ?") + "(?!\\d)"), "")
            .replace(/\s*,\s*,/g, ",").replace(/^[\s,]+|[\s,\-–—]+$/g, "").replace(/\s{2,}/g, " ").trim();
          if (/\p{L}/u.test(c)) out[i] = c;
        }
        // v10.12: line me DOOSRA pincode ("...Bakrota jaipur 303007" jab pin line 303006 hai) → pate se hatao,
        //         pin line wala rehta hai. Sheet me CHECK + Note "दो पिन" (twoPinNote dekho). Sirf tab jab
        //         pehle 2 ank pin line jaise ho — warna wo makan/plot number ho sakta hai.
        if (out[i] !== pinL && /\p{L}/u.test(out[i]) && !/^COD\b/i.test(out[i])) {
          let hit = false;
          const c2 = out[i].replace(/\s*[,\-–—]?\s*(?:pin\s*(?:code)?\s*[:.\-–—]?\s*)?(?<![\d\/\-])(\d{6})(?![\d\/\-])/gi, (m, d, off, whole) =>
            (d !== pinL && d.slice(0, 2) === pinL.slice(0, 2) &&
             !/(?:plot|house|h\.?\s*no|flat|shop|room|door|ward|survey|khasra|gali|sector|block|no|#)\.?\s*[:\-–—]?\s*$/i.test(whole.slice(0, off) + m.slice(0, m.indexOf(d)))) // "Plot 303009" makan number hai
              ? ((hit = true), "") : m)
            .replace(/\s*,\s*,/g, ",").replace(/^[\s,]+|[\s,\-–—.]+$/g, "").replace(/\s{2,}/g, " ").trim();
          if (hit && /\p{L}/u.test(c2)) out[i] = c2;
        }
      }
    }
  }

  // --- COD line hi nahi bani, par koi standalone BADA number pada hai ("1800")? ---
  //     Reseller ne "COD" label bhulaya hoga — use COD maan lo
  if (!out.some((l) => /^COD\b/i.test(l))) {
    const idx = out.findIndex((l, i) => {
      if (i === 0) return false;
      const t = l.trim();
      // (a) "1500-100=1400" jaisa COD-math   (b) akela bada number "1800"
      return /^\d{3,6}\s*-\s*\d{1,5}\s*=\s*\d{3,6}$/.test(t) ||
             (/^\d{3,5}$/.test(t) && parseInt(t, 10) >= 100);
    });
    if (idx !== -1) {
      const amt = out[idx].trim().replace(/\s+/g, "");
      out.splice(idx, 1);
      out.push("COD " + amt);
    }
  }

  // --- Pincode line ko COD line ke THEEK PEHLE lagao ---
  const pinIdx = out.findIndex((l) => /^\d{6}$/.test(l));
  const codIdx = out.findIndex((l) => /^COD\s/.test(l));
  if (pinIdx !== -1 && codIdx !== -1 && pinIdx !== codIdx - 1) {
    const [pinLine] = out.splice(pinIdx, 1);
    const newCodIdx = out.findIndex((l) => /^COD\s/.test(l));
    out.splice(newCodIdx, 0, pinLine);
  }

  // v10.9: NAAM wali line me poora pata bhi likha hai, aur wahi pata neeche ki lines me
  //        dobara hai ("Harpal singh vill. Bhadma .po .Rounta Teh. Shahkot ...").
  //        Pehle pate-shabd se pehle wala hissa hi naam hai — par tabhi kaato jab kata
  //        hua pata (lagbhag poora) neeche ki lines me pehle se ho. Kuch khota nahi.
  {
    const first = (out[0] || "").trim();
    const ws = first.split(/\s+/);
    if (out.length > 2 && (ws.length > 4 || first.length > 35)) {
      const norm = (w) => w.toLowerCase().replace(/[^a-z0-9]/g, "");
      const k = ws.findIndex((w, i) => i >= 1 && /^(?:vill|village|vpo|po|post|teh|tehsil|tahsil|dist|district|ward|house|plot|near|gram|gaon)$/.test(norm(w)));
      if (k >= 1 && k <= 4) {
        const nameP = ws.slice(0, k).join(" ").replace(/[\s,.\-]+$/, "");
        const restW = ws.slice(k).map(norm).filter(Boolean);
        const below = " " + out.slice(1).map((l) => l.toLowerCase().replace(/[^a-z0-9]+/g, " ")).join(" ") + " ";
        const found = restW.filter((w) => below.includes(" " + w + " ")).length;
        if (/^[\p{L} .'-]+$/u.test(nameP) && !/\d/.test(nameP) && restW.length >= 2 && found / restW.length >= 0.75) out[0] = nameP;
      }
    }
  }
  // v10.9: akeli chhoti line ("Shahkot") jo kisi doosri pate ki line me pehle se poori likhi hai → nakal, hatao
  {
    const isAddr = (l) => !/^COD\b/i.test(l) && !/^\d{6}$/.test(l) && !/^[6-9]\d{9}$/.test(l) && !/^\d+\s*g$/i.test(l) && !/^PPD$/i.test(l);
    for (let i = out.length - 1; i >= 1; i--) {
      const l = out[i].trim();
      if (!isAddr(l) || /\d/.test(l) || l.split(/\s+/).length > 3 || !/[\p{L}\p{M}]{3}/u.test(l)) continue; // v10.11: Hindi shabd (matra ke saath) bhi
      if (out.some((o, j) => j !== i && j >= 1 && isAddr(o) &&
          (o.trim().length > l.length || (j < i && o.trim().toLowerCase() === l.toLowerCase())) && dupInside(l, o))) out.splice(i, 1);
    }
  }
  // v10.10: AKELI label line. "Mobile No.:" (number nikal chuka) → hatao.
  //         "V.p.o" / "Disst" / "Gaav" (naam AGLI line me) → agli line ke saath jodo.
  //         Naam (pehli line) ke saath "=" jaisa bacha nishan bhi hatao.
  for (let i = out.length - 1; i >= 1; i--) {
    if (/^(?:mobile|mob|phone|ph|contact|whatsapp|मोबाइल)\.?\s*(?:no|number|नंबर)?\.?\s*[:.\-–—]*\s*$/iu.test(out[i])) out.splice(i, 1);
  }
  {
    const LONE = /^(?:v\.?\s*p\.?\s*o|vpo|p\.?\s*o|post|vill|village|gaav|gav|gaon|ganv|gram|teh|tehsil|tahsil|dist|distt|disst|district|jila|zila)\.*\s*[:\-–—]?\s*$/i;
    const okNext = (n) => n && /\p{L}{2}/u.test(n) && !/^COD\b/i.test(n) && !/^\d{6}$/.test(n) && !/^[6-9]\d{9}$/.test(n) && !LONE.test(n);
    for (let i = 1; i < out.length - 1; i++) {
      if (LONE.test(out[i]) && okNext(out[i + 1])) {
        const lab = out[i].replace(/[\s:\-–—]+$/, "").replace(/\.+$/, "");
        out.splice(i, 2, lab + " " + out[i + 1]);
      }
    }
  }
  // v10.12: tuta hua doosra phone ("70163 60941/942918251" → bacha "/942918251") — adhoora number label par bekaar
  for (let i = out.length - 1; i >= 1; i--) if (/^\/\s*\d{5,9}$/.test(out[i])) out.splice(i, 1);
  // v10.12: akeli "India" line (desh ka naam label par nahi chahiye)
  for (let i = out.length - 1; i >= 1; i--) if (/^india\.?$/i.test(out[i])) out.splice(i, 1);
  // v10.12: "Assamassam" — rajya ka naam do baar chipka → ek baar
  for (let i = 1; i < out.length; i++) {
    if (/^COD\b/i.test(out[i])) continue;
    out[i] = out[i].replace(/\b(\p{L}{4,})(\1)\b/giu, (m, a) =>
      ALL_STATES.some((st) => st.toLowerCase() === a.toLowerCase()) ? a : m);
    // v10.14: poori line hi ek shabd do baar chipka ("Mumbaimumbai") → ek baar; wahi naam upar ki line me ho to ye line nakal hai, hatao
    const one = out[i].replace(/^(\p{L}{4,})\1$/iu, "$1");
    if (one !== out[i]) {
      out[i] = one;
      if (out.some((o, j) => j >= 1 && j !== i && !/^COD\b/i.test(o) && (o.trim().toLowerCase() === one.toLowerCase() || dupInside(one, o)))) { out.splice(i, 1); i--; }
    }
  }
  // v10.11: jo label line ab bhi AKELI bachi ("PO" pincode nikalne ke baad, khali "Post Office") → hatao
  for (let i = out.length - 1; i >= 1; i--) {
    if (/^(?:v\.?\s*p\.?\s*o|vpo|p\.?\s*o|post|post\s*office|vill|village|teh|tehsil|tahsil|dist|distt|district|jila|zila|state|city|address|add|pin|pin\s*code|pincode|sub|sub[\s-]*dist(?:rict)?|distic|distik|dis|jilla)\.*\s*[:\-–—]?\s*$/i.test(out[i])) out.splice(i, 1); // v10.13: akela "SUB"; v10.14: "Distic."
  }
  // v10.9: pincode hatne ke baad bacha khali "No.," ("Rajasthan pin code nombar 312001, Chittorgarh")
  for (let i = 1; i < out.length; i++) if (!/^COD\b/i.test(out[i])) out[i] = out[i].replace(/\s+No\.\s*,/g, ",");

  // v10.14: line ke aakhir me ", Sikar, Rajasthan" jab wahi "sikar Rajasthan" theek pehle likha ho → nakal hatao
  for (let i = 1; i < out.length; i++) {
    if (/^COD\b/i.test(out[i]) || !/,/.test(out[i])) continue;
    const ps = out[i].split(/\s*,\s*/);
    const nz = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    for (const k of [2, 1]) {
      if (ps.length <= k) continue;
      const tail = nz(ps.slice(-k).join(" ")), head = nz(ps.slice(0, -k).join(" "));
      // ("New Delhi, Delhi" — akela rajya naam bade naam ka hissa hai, use mat chhedo)
      if (k === 1 && head !== tail && ALL_STATES.some((st) => st.toLowerCase() === tail)) continue;
      if (tail.length >= 4 && (head === tail || head.endsWith(" " + tail))) { out[i] = ps.slice(0, -k).join(", "); break; }
    }
  }
  // v10.14: pate ki pehli line grahak ke naam se shuru ("Paramveer singh chouhan Vill. Delwara ...") → naam wala hissa hatao
  //          (sirf jab naam ke baad 0-2 shabd aur phir pate ka label ho)
  {
    const nmW = (out[0] || "").toLowerCase().replace(/[^a-z ]/g, " ").trim().split(/\s+/).filter(Boolean);
    const ai = out.findIndex((l, i) => i >= 1 && !/^[6-9]\d{9}$/.test(l) && !/^(?:[SWDC]\s*\/\s*[O0]\b)/i.test(l));
    if (nmW.length >= 2 && ai >= 1) {
      const ws = out[ai].split(/\s+/);
      const low = ws.map((w) => w.toLowerCase().replace(/[^a-z]/g, ""));
      if (nmW.every((w, j) => low[j] === w)) {
        const k = low.findIndex((w, j) => j >= nmW.length && j <= nmW.length + 2 &&
          /^(?:vill|village|vpo|po|post|gram|ward|house|h|near|plot|flat|shop|dist|teh|mu|at)$/.test(w));
        // beech ke shabd jagah ka naam na ho ("Shiv Shankar Nagar Near ...", "Gopal Singh Colony Ward 5" — ye colony ka naam hai)
        const gapPlace = k !== -1 && low.slice(nmW.length, k).some((w) =>
          /^(?:nagar|colony|ki|ka|ke|dhani|mohalla|mohala|road|marg|vihar|puri|pura|puram|gali|chowk|chauk|bazar|bazaar|market|basti|enclave|park|society|apartment|complex|sadan|bhawan|bhavan|niwas|nivas|mandir|school|layout|wadi|wada|tola|tala|ganj|bagh|kheda|khera|nivas|sector|phase|block|lane|street)$/.test(w));
        if (k !== -1 && !gapPlace) out[ai] = ws.slice(k).join(" ");
      }
    }
  }
  // v10.13: chhoti safai — ", , ," / ",," → ek comma; "Near Near" / "Nr Nr" → ek
  for (let i = 1; i < out.length; i++) {
    if (/^COD\b/i.test(out[i])) continue;
    out[i] = out[i].replace(/\s*,(?:\s*,)+\s*/g, ", ").replace(/\b(near|nr)\.?\s+(?:near|nr)\b\.?/gi, "$1")
      .replace(/^[\s,]+|[\s,]+$/g, "").replace(/\s{2,}/g, " ");
  }
  // v10.13: akeli line me rajya ka chhota/galat naam ("MH", "Odissa") jab poora naam doosri line me hai → nakal hatao
  {
    const AL = { mh: "maharashtra", up: "uttar pradesh", mp: "madhya pradesh", rj: "rajasthan", gj: "gujarat", hr: "haryana",
      pb: "punjab", br: "bihar", cg: "chhattisgarh", jh: "jharkhand", ka: "karnataka", tn: "tamil nadu", ap: "andhra pradesh",
      ts: "telangana", wb: "west bengal", odissa: "odisha", orissa: "odisha", odisa: "odisha", uk: "uttarakhand" };
    for (let i = out.length - 1; i >= 1; i--) {
      const full = AL[out[i].toLowerCase().replace(/[^a-z]/g, "")];
      if (full && out[i].trim().length <= 8 &&
          out.some((o, j) => j !== i && j >= 1 && new RegExp("(^|[^a-z])" + full + "([^a-z]|$)", "i").test(o))) out.splice(i, 1);
    }
  }
  // v10.13: NAAM ki line ki safai
  if (out.length > 2) {
    let nm = out[0].trim();
    // (a) poora naam do baar: "Balasheb shivaji jadhavar Balasheb shivaji jadhavar" / "Bunty Kumar Bunty Kumar"
    const w = nm.split(/\s+/);
    if (w.length >= 4 && w.length % 2 === 0 &&
        w.slice(0, w.length / 2).join(" ").toLowerCase() === w.slice(w.length / 2).join(" ").toLowerCase()) nm = w.slice(0, w.length / 2).join(" ");
    // (b) turant dohraya shabd: "Rama Shankar Prasad Prasad" → "Rama Shankar Prasad"
    nm = nm.replace(/(?<![\p{L}])(\p{L}{4,})\s+\1(?![\p{L}])/giu, "$1");
    // (c) naam me rajya ("Raj Narayan Bhat Madhya Pradesh Bhatt") — wahi rajya neeche likha ho tabhi
    const below = out.slice(1).join(" ").toLowerCase();
    for (const st of ALL_STATES) {
      if (st.length < 5) continue;
      const re = new RegExp("\\s+" + st.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s+\\p{L}|$)", "iu");
      if (re.test(nm) && below.includes(st.toLowerCase()) && nm.replace(re, "").trim().split(/\s+/).length >= 2) { nm = nm.replace(re, "").trim(); break; }
    }
    // (b2) paas-paas ke do shabd, ek doosre ka lamba roop ("Bhat Bhatt") → lamba wala
    nm = nm.replace(/(?<![\p{L}])(\p{L}{4,})\s+(\p{L}{5,})(?![\p{L}])/gu, (m, a, b) =>
      b.toLowerCase() === (a + a.slice(-1)).toLowerCase() ? b : m); // sirf aakhri akshar dohra ("Bhat Bhatt"); "Kumar Kumari" nahi
    // (d) naam ke baad comma se company/pata ("Vivek Patel, Vardhman Plastochem pvt Ltd, Dabhel Daman")
    //     — comma ke baad wala (lagbhag) poora neeche ki lines me ho tabhi kaato
    const normW = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
    const sk = (x) => x.replace(/[aeiou]/g, "");
    const belowW = new Set(normW(out.slice(1).filter((l) => !/^COD\b/i.test(l)).join(" ")));
    const belowSk = new Set([...belowW].filter((x) => x.length >= 4).map(sk));
    const has = (x) => belowW.has(x) || (x.length >= 4 && belowSk.has(sk(x)));
    const cm = nm.match(/^([\p{L} .'-]{3,40}?)\s*,\s*(.+)$/u);
    if (cm && cm[1].trim().split(/\s+/).length >= 2) {
      const rw = normW(cm[2]);
      if (rw.length >= 2 && rw.filter(has).length / rw.length >= 0.75) nm = cm[1].trim();
    }
    // (e) lambi naam-line me pata, jo neeche DOBARA likha hai ("Amrendra kumar janak Pur bhadra kali colony road no 3")
    //     — pehla shabd jahan se baaki (75%+) neeche mil jaye, wahi se kaato. Naam kam se kam 2 shabd.
    {
      const ws = nm.split(/\s+/);
      if (ws.length > 4 || nm.length > 35) {
        for (let k = 2; k <= Math.min(4, ws.length - 2); k++) {
          const nameP = ws.slice(0, k).join(" ").replace(/[\s,.\-]+$/, "");
          const rw = normW(ws.slice(k).join(" "));
          const restT = ws.slice(k).join(" ");
          if (!/^[\p{L} .'-]+$/u.test(nameP) || rw.length < 3 || !(ADDRESS_HINT_RE.test(restT) || /\d/.test(restT))) continue; // baaki me pate-shabd ya number ho (sirf naam ke shabd nahi)
          if (has(rw[0]) && rw.filter(has).length / rw.length >= 0.75) { nm = nameP; break; }
        }
      }
    }
    out[0] = nm;
    // (f) naam Hindi me + agli line me wahi naam angrezi me ("रवंदळे श्याम वसंत" | "Rawandale Shyam Vasant")
    //     → angrezi wala naam rakho, Hindi line hatao (pate me naam dobara nahi chahiye)
    if (/^[\u0900-\u097F\s.]+$/.test(nm)) {
      const skD = (x) => x.toLowerCase().replace(/[^a-z ]/g, "").replace(/[aeiouyh]/g, "").replace(/w/g, "v").replace(/(.)\1+/g, "$1").trim();
      const dn = skD(devToHinglish(nm)).split(/\s+/);
      for (let i = 1; i <= Math.min(3, out.length - 1); i++) {
        const en = out[i].trim();
        if (/^[6-9]\d{9}$/.test(en)) continue;
        const ew = skD(en).split(/\s+/);
        if (/^[A-Za-z .]+$/.test(en) && ew.length === dn.length && dn.length >= 2 &&
            ew.filter((x, j) => x === dn[j]).length >= dn.length - 1 && skD(en).replace(/\s/g, "").length >= 4) {
          out[0] = en; out.splice(i, 1);
        }
        break;
      }
    }
  }

  // NOTE: State/District bot KHUD SE add nahi karega — reseller likhe to hi rahega
  return enforceFormat(out.join("\n"));
}

// ============================================================
//  2) VALIDATION LAYER — deterministic, kabhi galat nahi
// ============================================================

// Pincode ke pehle 2 digits → State (lenient — border zones me multiple allowed)
const PIN_STATE = {
  11: ["Delhi"], 12: ["Haryana"], 13: ["Haryana", "Punjab"],
  14: ["Punjab"], 15: ["Punjab"], 16: ["Punjab", "Chandigarh"],
  17: ["Himachal Pradesh"], 18: ["Jammu & Kashmir", "Jammu and Kashmir"], 19: ["Jammu & Kashmir", "Jammu and Kashmir"],
  20: ["Uttar Pradesh"], 21: ["Uttar Pradesh"], 22: ["Uttar Pradesh"], 23: ["Uttar Pradesh"],
  24: ["Uttar Pradesh", "Uttarakhand"], 25: ["Uttar Pradesh", "Uttarakhand"],
  26: ["Uttar Pradesh", "Uttarakhand"], 27: ["Uttar Pradesh"], 28: ["Uttar Pradesh"],
  30: ["Rajasthan"], 31: ["Rajasthan"], 32: ["Rajasthan"], 33: ["Rajasthan"], 34: ["Rajasthan"],
  36: ["Gujarat"], 37: ["Gujarat"], 38: ["Gujarat"], 39: ["Gujarat"],
  40: ["Maharashtra", "Goa"], 41: ["Maharashtra"], 42: ["Maharashtra"], 43: ["Maharashtra"], 44: ["Maharashtra"],
  45: ["Madhya Pradesh"], 46: ["Madhya Pradesh"], 47: ["Madhya Pradesh"], 48: ["Madhya Pradesh"],
  49: ["Chhattisgarh"],
  50: ["Telangana"], 51: ["Andhra Pradesh"], 52: ["Andhra Pradesh"], 53: ["Andhra Pradesh"],
  56: ["Karnataka"], 57: ["Karnataka"], 58: ["Karnataka"], 59: ["Karnataka"],
  60: ["Tamil Nadu"], 61: ["Tamil Nadu"], 62: ["Tamil Nadu"], 63: ["Tamil Nadu"], 64: ["Tamil Nadu"],
  67: ["Kerala"], 68: ["Kerala"], 69: ["Kerala"],
  70: ["West Bengal"], 71: ["West Bengal"], 72: ["West Bengal"], 73: ["West Bengal", "Sikkim"], 74: ["West Bengal"], // v10.13: Sikkim (737xxx)
  75: ["Odisha"], 76: ["Odisha"], 77: ["Odisha"],
  78: ["Assam"], 79: ["Arunachal Pradesh", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Tripura"],
  80: ["Bihar"], 81: ["Bihar", "Jharkhand"], 82: ["Jharkhand", "Bihar"],
  83: ["Jharkhand"], 84: ["Bihar"], 85: ["Bihar", "Jharkhand"],
};

// ============================================================
//  ADDRESS FITTER (v10.3) — booking ke time lamba address KAT jata hai,
//  isliye ASLI address (naam / phone / pincode / COD / weight ko CHHOD kar)
//  ko 100 character ke andar laate hai.
//
//  SIDHI BAAT: 100 ke ANDAR hai to kuch bhi nahi chhuta. Jab bada ho tabhi,
//  neeche wali SEEDHI me, aur jaise hi fit ho jaye WAHI RUK jaata hai —
//  zarurat se zyada kabhi nahi katta.
//    1. Label chhote karo      (Post Office: → PO)      — kuch nahi khota
//    2. Ek hi naam baar-baar   (PO/Teh/Dist Sitapur)    — kuch nahi khota
//    3. Aam shabd chhote       (Road → Rd)              — kuch nahi khota
//    4. State hatao            (pincode se pata chalta hai)
//    5. Landmark hatao         (Near ... wala hissa)    — sabse aakhir me
//
//  Gaon ka naam, PO, makan/ward number, Tehsil, Dist KABHI nahi hatte.
// ============================================================
const ADDR_LIMIT = 100;

const ALL_STATES = [...new Set(Object.values(PIN_STATE).flat())];

// Address block alag karo — enforceFormat jaisa hi batwara
function splitParts(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const head = [], tail = [], addr = [];
  let seenAddr = false;
  for (const l of lines) {
    if (/^[6-9]\d{9}$/.test(l) || /^(?:[SWD]\s*\/\s*[O0]\b|son\s+of\b|wife\s+of\b|daughter\s+of\b)/i.test(l)) {
      (seenAddr ? addr : head).push(l); continue;
    }
    if (/^\d{6}$/.test(l) || /^COD\s+[\d,]/i.test(l) || /^\d+g$/i.test(l)) { tail.push(l); continue; }
    if (!seenAddr && head.length === 0) { head.push(l); continue; } // naam = pehli line
    seenAddr = true; addr.push(l);
  }
  return { head, addr, tail };
}

const addrLen = (addr) => addr.join("\n").length;

// v10.12: NAAM ki line me hi pata ("Gautam Plywood Station Area Dondaicha (Maharashtra)") →
//         naam alag, baaki pate ki pehli line. Sirf tab jab naam ke kam se kam 2 shabd bache
//         aur pate wale hisse me bhi 2+ shabd ho ("Ram Nagar" jaise naam nahi katenge).
const NAME_ADDR_WORD_RE = /^(?:mu|po|vpo|station|steshan|area|road|rd|marg|colony|market|bazar|bazaar|chowk|chauraha|mandir|gali|mohalla|sector|ward|village|vill|post|dist|district|tehsil|near|opp|opposite|behind)$/i;
// v10.13: "mu" / "po" / "vpo" bhi (Marathi "Suresh D Aaher Mu Po Ghargav ...") — cut hamesha 3rd shabd ya baad me
function splitNameAddress(text) {
  const lines = text.split("\n");
  if (lines.length < 3) return text;
  const name = lines[0].trim();
  const words = name.split(/\s+/);
  let cut = -1;
  for (let i = 2; i < words.length; i++) {
    if (NAME_ADDR_WORD_RE.test(words[i].replace(/[^\p{L}]/gu, ""))) { cut = i; break; }
  }
  if (cut === -1 || !(words.length > 4 || name.length > 35)) return text; // sirf LAMBI naam-line ("Mohan Lal Bazar Wala" naam hi hai)
  const nm = words.slice(0, cut).join(" ").replace(/[\s,.\-–—]+$/g, "");
  const rest = words.slice(cut).join(" ").replace(/^[\s,.\-–—]+/g, "").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  if (nm.split(/\s+/).length < 2 || rest.split(/\s+/).length < 2 || /\d/.test(nm)) return text;
  // pate ki line phone(s) aur S/O ke BAAD aayegi
  let at = 1;
  while (at < lines.length && (/^[6-9]\d{9}$/.test(lines[at].trim()) || /^(?:[SWD]\s*\/\s*[O0]\b|son\s+of\b|wife\s+of\b|daughter\s+of\b)/i.test(lines[at].trim()))) at++;
  return [nm, ...lines.slice(1, at), rest, ...lines.slice(at)].join("\n");
}
// v10.12: Hindi badalne ke baad poori line me ek hi shabd do baar ("Kutnasir Kutnasir") → ek baar
function dedupeTwinLine(text) {
  return text.split("\n").map((l, i) => {
    if (i === 0) return l;
    const m = l.trim().match(/^(\p{L}{4,})[\s,]+(\p{L}{4,})$/u);
    return m && m[1].toLowerCase() === m[2].toLowerCase() ? m[1] : l;
  }).join("\n");
}

function fitAddress(text, limit = ADDR_LIMIT) {
  text = dedupeTwinLine(splitNameAddress(text)); // v10.12
  const { head, addr, tail } = splitParts(text);
  if (addr.length === 0 || addrLen(addr) <= limit) return text; // 82% yahi se wapas
  let A = addr.slice();
  const fitState = {}; // seedhi ke baad wale kaam yahan rakhe jate hai
  const done = () => addrLen(A) <= limit;
  const tidy = (arr) =>
    arr.map((s) => s.replace(/\s{2,}/g, " ")
                    .replace(/\s*,\s*/g, ", ")   // comma ke baad hamesha ek space
                    .replace(/^[\s,:\-–—]+|[\s,:\-–—]+$/g, "").trim())
       .filter(Boolean);

  // ---- 1. LABEL chhote (kuch nahi khota) ----
  const LBL = [
    [/\bv\.?\s*p\.?\s*o\.?\s*[:\-–—]?\s*/gi, "VPO "],
    [/\b(?:post\s*off?ice|post|p\.?\s*o\.?)\s*[:\-–—]\s*/gi, "PO "],
    // v10.7: "Landmark in the village: Gandhi Chowk" → "Gandhi Chowk"
    [/\b(?:landmark|land\s*mark)\s+(?:in|of)\s+(?:the\s+)?(?:village|gaon|area)\s*[:\-–—]\s*/gi, ""],
    [/\bhouse\s*\/\s*(?:area|locality)\s*[:\-–—]\s*/gi, ""], // v10.11: "House/Area: Sonarbhat Lane"
    [/\b(?:village|vill|gram|gaon)\s*(?:\/\s*(?:city|town|area|locality)\s*)?\/?\s*[:\-–—]\s*/gi, "Vill "], // v10.11: "Village/Locality:" bhi // v10.4: "Village/City:", v10.7: "Village/Area:" bhi
    // v10.7: "Tehsil / Taluka:" aur "Tehsil (Sub-district):" → ek hi "Teh "
    [/\b(?:tehsil|tahsil|taluka|taluk|teh)\s*(?:\/\s*(?:mandal|taluka|taluk|tehsil|tahsil))?\s*(?:\(\s*sub[\s-]*district\s*\))?\s*[:\-–—]\s*/gi, "Teh "],
    [/\b(?:district|distt?)\s*[:\-–—]\s*/gi, "Dist "],
    [/\b(?:state|city|town|landmark|land\s*mark|area|locality|colony\s*\/\s*area)\s*(?:\/\s*\w+)?\s*[:\-–—.]\s*/gi, ""],
    [/\bfamous\s*place\s*[:\-–—.]\s*/gi, ""], // v10.10
    [/(^|,\s*)road\s*:\s*/gi, "$1"], // v10.11: "Road: Pilerni Industrial Road" (sirf colon — "Road-12" asli gali hai)
    [/\b(house|plot|flat|shop|ward|room|gali|street|survey|building|bldg|door)\s*(?:\/\s*\w+)?\s*no\.?\s*[:\-–—.]*\s*(?=\S)/gi, (m, w) => w + " "], // v10.9: "No...113" ke dots bhi
    // Bina colon ke label: "Post Office Jogeshwari", "District Wardha", "Village Khapri"
    // (aage road/marg/nagar ho to mat chhedo — "Village Road" naam bach jaye)
    [/(^|,\s*)post\s*off?ice\s+(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1PO "],
    [/(^|,\s*)(?:village|gram)\s+(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1Vill "],
    [/(^|,\s*)(?:district|distt)\s+(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1Dist "],
    // "PO Chandrapur (Main Post Office)" → "PO Chandrapur"
    // SIRF angrezi ka ye FAALTU label bracket me. "(Mungapur)" jaisa DUSRA GAON ka
    // naam, aur "Arniyali B.O" / "Khichan S.O" ko ye KABHI nahi chhuta.
    [/\s*\(\s*(?:main|head|general)?\s*(?:post|head)\s*off?ice\s*\)/gi, ""],
    // Hinglish labels — "Jila Etawah", "Gav Jogeshwari", "Mu Khapri"
    [/(^|,\s*)(?:jila|jilla|zila)\s*[:\-–—]?\s*(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1Dist "],
    [/(^|,\s*)(?:gav|gaon|ganv)\s*[:\-–—]?\s+(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1Vill "],
    [/(^|,\s*)(?:tehsil|tahsil|taluka)\s+(?!(?:rd|road|marg|ngr|nagar)\b)/gi, "$1Teh "],
  ];
  A = tidy(A.map((s) => { for (const [re, to] of LBL) s = s.replace(re, to); return s; }))
        .filter((s) => !/^(?:PO|VPO|Vill|Teh|Dist)$/i.test(s)); // khali label line
  if (done()) return rebuild(head, A, tail);

  // ---- 2. Ek hi naam PO/Vill/Teh/Dist me baar-baar → ek line (kuch nahi khota) ----
  {
    const grp = {};
    A.forEach((s, i) => {
      const m = s.match(/^(PO|VPO|Vill|Teh|Dist)\s+(.+)$/i);
      if (m) (grp[m[2].trim().toLowerCase()] ||= []).push({ i, lab: m[1], name: m[2].trim() });
    });
    const drop = new Set();
    for (const k in grp) {
      const g = grp[k];
      if (g.length < 2) continue;
      const labs = [...new Set(g.map((x) => x.lab))].join("/");
      A[g[0].i] = labs + " " + g[0].name;
      g.slice(1).forEach((x) => drop.add(x.i));
    }
    if (drop.size) A = A.filter((_, i) => !drop.has(i));
  }
  if (done()) return rebuild(head, A, tail);

  // ---- 2b. Wahi jagah ka naam poore address me baar-baar (kuch nahi khota) ----
  //      "PO Jogeshwari West S.O., Jogeshwari West, ..., Gav Jogeshwari West"
  //      LABEL wala hissa HAMESHA rahega (aapka niyam), sirf BINA-LABEL wali
  //      nakal hategi jo kisi dusre hisse ke andar pehle se maujood hai.
  {
    const LAB = /^(?:PO|VPO|Vill|Teh|Dist|Gav|Gaon|Ganv|Gram|Jila|Mu|Via|H\.?No|Ward|Plot|Flat|Shop|House)\b/i;
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const parts = []; // {li, pi, txt}
    A.forEach((l, li) => l.split(/\s*,\s*/).forEach((p, pi) => parts.push({ li, pi, txt: p.trim() })));
    // "PO, Jodhpur" — pichla hissa sirf LABEL ho to aage wala naam USI label ka hai,
    // wo kabhi nahi hatega (chahe wo naam kahi aur bhi likha ho).
    const LAB_ONLY = /^(?:PO|VPO|Vill|Teh|Dist|Gav|Gaon|Ganv|Gram|Jila|Mu|Via|Post|Village|District|Tehsil)\.?$/i;
    const kill = new Set();
    for (const p of parts) {
      const n = norm(p.txt);
      if (!n || n.length < 4 || LAB.test(p.txt)) continue; // label wala kabhi nahi
      const prev = parts.find((q) => q.li === p.li && q.pi === p.pi - 1);
      if (prev && LAB_ONLY.test(prev.txt.trim())) continue; // label ke turant baad ka naam
      const inside = parts.some(
        (q) => q !== p && !kill.has(q) && norm(q.txt) !== n &&
               new RegExp("(^| )" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "( |$)").test(norm(q.txt))
      );
      if (inside) kill.add(p);
    }
    if (kill.size) {
      A = tidy(A.map((l, li) =>
        l.split(/\s*,\s*/).filter((_, pi) => ![...kill].some((k) => k.li === li && k.pi === pi)).join(", ")
      ));
    }
  }
  if (done()) return rebuild(head, A, tail);

  // ---- 2c. Bracket me wahi naam jo pehle se likha hai (kuch nahi khota) ----
  //      "...Navjoti Manovikas School ( Jodhpur)" + upar "PO, Jodhpur" → bracket hatao.
  //      "PO/Vill Khapri (Mungapur)" me Mungapur kahi aur nahi hai → wo RAHEGA.
  {
    const flat = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const next = A.map((l) =>
      l.replace(/\s*\(\s*([^()]{3,30}?)\s*\)/g, (m, inner) => {
        const n = flat(inner);
        if (!n) return m;
        const baaki = flat(A.join(" ").replace(m, " "));
        return new RegExp("(^| )" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "( |$)").test(baaki)
          ? "" : m;
      })
    );
    const t2 = tidy(next);
    if (t2.length) A = t2;
  }
  if (done()) return rebuild(head, A, tail);

  // ---- 4. BHARATIYA DAK ki zarurat ke hisaab se hatao ----
  //
  //  Speed Post ka asli safar:
  //    PIN CODE  → parcel sahi delivery post office tak pahunchta hai (machine sorting)
  //    PO / Gaon → us office ka DAAKIYA apne beat me dhundhta hai
  //    Makan no / Landmark → aakhri darwaza
  //
  //  "India" ko koi nahi padhta (saara parcel desh ke andar hi hai).
  //  State / District / Tehsil bhi daakiya nahi padhta — wo PIN se pehle hi tay ho chuke.
  //  Isliye SABSE PEHLE wahi hatte hai, aur LANDMARK SABSE AAKHIR me —
  //  kyunki gaon-dehat me daakiya asal me usi se ghar dhundhta hai.
  //
  //  Hatane ka kram (sabse kam kaam ka → sabse zyada kaam ka):
  //     India  →  State  →  District  →  Tehsil  →  Landmark
  //  Gaon, PO, makan/ward number KABHI nahi hatte.
  {
    const bare = (s) => s.trim().toLowerCase().replace(/[^a-z& ]/g, "").trim();
    const isIndia = (s) => /^(?:india|bharat|bharath|hindustan|ind)$/.test(bare(s));
    const isState = (s) => ALL_STATES.some((st) => st.toLowerCase() === bare(s));
    const isDist  = (s) => /^dist\b/i.test(s.trim());
    const isTeh   = (s) => /^teh\b/i.test(s.trim());
    const LM      = /^(?:Nr|Opp|Beh|samne|paas|pass)\b/i;
    // 🛡️ Jis hisse me koi NUMBER ho use KABHI mat hatao — "Opp Lifeline Hospital Plot No 1"
    //    me "Plot No 1" ASLI makan ka number ho sakta hai. Thoda lamba rehna chalega,
    //    par makan ka number kabhi nahi khona chahiye.
    // 🛡️ LAMBA hissa sirf landmark nahi hota — usme aage aur bhi ASLI pata hota hai.
    //    "Nr Vasundhara Hosp K Sath Navjoti Manovikas School (Jodhpur)" me
    //    school aur sheher dono hai. Aise hisse ko poora mat hatao —
    //    address thoda lamba reh jaye wo chalega, par jagah ka naam nahi khona chahiye.
    const isLM = (s) => LM.test(s.trim()) && !/\d/.test(s) && s.trim().length <= 35;

    // ZARURI: pehle sirf "Dist"/"Teh" ka LABEL hatao, SHEHER ka naam RAKHO.
    // "Dist Ahmedabad" → "Ahmedabad" (5 akshar bache, naam bach gaya).
    // Naam tabhi jayega jab iske baad bhi jagah kam pade.
    // Isi se address 95-100 ke beech aata hai, 87 par girta nahi.
    const wasDist = new Set(), wasTeh = new Set();
    if (!done()) {
      A = A.map((s) => {
        // v10.9: jud a label "Teh/Dist X" → poora label hatao ("/Dist X" mat chhodo)
        if (isDist(s)) { const n = s.replace(/^dist\.?\s*(?:\/\s*teh\.?\s*)?[:\-]?\s*/i, "").trim(); if (n) { wasDist.add(n); return n; } }
        if (isTeh(s))  { const n = s.replace(/^teh\.?\s*(?:\/\s*dist\.?\s*)?[:\-]?\s*/i, "").trim();  if (n) { wasTeh.add(n);  return n; } }
        return s;
      });
    }
    const wasDistLine = (s) => wasDist.has(s.trim());
    const wasTehLine = (s) => wasTeh.has(s.trim());

    // Ek cheez hatane ka tarika — pehle comma wala HISSA, phir poori line
    // lineOnly = sirf POORI LINE dekho, line ke andar ke hisse nahi.
    // District/Tehsil ke liye ZARURI hai: "Dist Jodhpur" ka label hat kar wo
    // akela "Jodhpur" ban chuka hai — agar hisse bhi dekhe to "PO, Jodhpur"
    // wala Jodhpur bhi kat jata, jo us PO ka naam hai.
    // ⚠️ SABSE ZARURI NIYAM: EK BAAR ME SIRF EK CHEEZ HATTI HAI.
    //    Har hatane ke baad dobara naapa jata hai, aur jaise hi 100 ke andar
    //    aaya WAHI RUK JATA HAI. Pehle saare landmark ek saath ud jate the —
    //    isi se 134 ka address 57 par gir gaya tha.
    //    CHHOTA hissa pehle jata hai, taaki SABSE KAM akshar kate aur
    //    address 100 ke jitna paas ho sake utna paas rahe.
    const applyDrop = (drop, lineOnly) => {
      // (a) PEHLE line ke andar ka comma wala HISSA — ek-ek karke
      //     ("Nr Meera Chowk, Beh Govt Soc, Hotel Vinayak Palace" me se
      //      sirf "Nr Meera Chowk" jaye, baaki dono bache rahe)
      if (!lineOnly) {
        for (;;) {
          if (done()) return;
          let best = null;
          A.forEach((s, li) => {
            const ps = s.split(/\s*,\s*/);
            if (ps.length < 2) return; // akela hissa = poori line, use (b) dekhega
            ps.forEach((p, pi) => {
              if (!drop(p)) return;
              if (!best || p.trim().length < best.len) best = { li, pi, len: p.trim().length };
            });
          });
          if (!best) break;
          const next = tidy(A.map((s, li) =>
            li !== best.li ? s : s.split(/\s*,\s*/).filter((_, pi) => pi !== best.pi).join(", ")
          ));
          if (!next.length) break;
          A = next;
        }
      }
      // (b) PHIR poori line — bhi ek-ek karke, chhoti line pehle
      //     (line khud wahi cheez ho, ya uske SAARE hisse wahi cheez ho)
      const dropLine = (s) => {
        if (drop(s)) return true;
        const ps = s.split(/\s*,\s*/).map((x) => x.trim()).filter(Boolean);
        return ps.length > 1 && ps.every(drop);
      };
      for (;;) {
        if (done()) return;
        if (A.length <= 1) return; // poora address kabhi khali mat karo
        let bi = -1, bl = Infinity;
        A.forEach((s, i) => { if (dropLine(s) && s.length < bl) { bl = s.length; bi = i; } });
        if (bi === -1) return;
        A = A.filter((_, i) => i !== bi);
      }
    };

    // "India" aur State ka koi MOL nahi (PIN se pata chal jate hai) —
    // isliye ye shabd chhote karne se bhi PEHLE jate hai.
    applyDrop(isIndia);
    applyDrop(isState);
    fitState.applyDrop = applyDrop;
    fitState.rest = [[wasDistLine, true], [wasTehLine, true], [isLM, false]];


  // ---- ab shabd chhote karo (upar wale zero-cost kaam ke BAAD) ----
  //      Jab tak 100 ke andar na aa jaye tabhi agla shabd chhota hota hai.
  //      Isliye "Market" tabhi "Mkt" banega jab sach me jagah kam padegi.
  //      Kram: sabse aam/pehchana-jaane wala pehle.
  const WORD = [
    [/\bnear\s*:?\s*/gi, "Nr "],       // "Near:" ka colon bhi jata hai
    [/\bopposite\s*:?\s*/gi, "Opp "],
    [/\bbehind\s*:?\s*/gi, "Beh "],
    [/\broad\b/gi, "Rd"],
    [/\bnagar\b/gi, "Ngr"],
    [/\bnumber\b/gi, "No"],
    [/\bcolony\b/gi, "Col"],
    [/\bsociety\b/gi, "Soc"],
    [/\bfloor\b/gi, "Flr"],
    [/\bbuilding\b/gi, "Bldg"],
    [/\bapartment\b/gi, "Apt"],
    [/\bstation\b/gi, "Stn"],
    [/\bhospital\b/gi, "Hosp"],
    [/\bmarket\b/gi, "Mkt"],
    [/\bcrossing\b/gi, "Crsg"], // v10.11: "4 cross" (Bangalore ki gali) mat chhedo
  ];
  for (const [re, to] of WORD) {
    if (done()) break;
    const next = tidy(A.map((s) => s.replace(re, to)));
    if (next.length) A = next;
  }
  if (done()) return rebuild(head, A, tail);

    // Ab baaki — District ka naam, Tehsil ka naam, phir LANDMARK sabse aakhir me.
    // Jaise hi 100 ke andar aaya WAHI RUK JAO.
    for (const [drop, lineOnly] of fitState.rest) fitState.applyDrop(drop, lineOnly);
  }
  return rebuild(head, A, tail);
}

// v10.9: chhoti line "t" doosri line "o" me poori likhi hai? Sirf tab nakal jab "o" me naam ke baad
//        kuch na ho ya sirf label (Dist/Teh/PO) ho. "Jaipur" ≠ "Jaipur Road", "Hanumangarh" ≠ "Hanumangarh Town".
function dupInside(t, o) {
  const nm = (l) => " " + l.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim() + " "; // v10.11: Hindi matra (\p{M}) bhi shabd ka hissa
  const T = nm(t), O = nm(o);
  let at = O.indexOf(T);
  while (at !== -1) {
    const next = O.slice(at + T.length).split(" ")[0] || "";
    // aage kuch nahi, ya agla shabd sirf label hai (Dist/Teh/PO...) → wahi naam dobara hai
    if (!next || /^(?:po|post|vpo|vill|village|teh|tehsil|tahsil|dist|district|state|pin|via)$/.test(next)) return true;
    // v10.11: "Mustafabad Khurd" / "Mustafabad Khurd, Uttar Pradesh" — aage sirf rajya ka naam
    const restS = O.slice(at + T.length).trim();
    if (restS && ALL_STATES.some((st) => st.toLowerCase().replace(/[^a-z]+/g, " ").trim() === restS)) return true;
    at = O.indexOf(T, at + 1);
  }
  return false;
}

function rebuild(head, addr, tail) {
  // v10.8: label hatne ke baad bani BILKUL ek jaisi line ("Nashik" / "Nashik") ek hi rakho
  const seenA = new Set();
  addr = addr.filter((s) => { const k = s.trim().toLowerCase(); if (!k) return true; if (seenA.has(k)) return false; seenA.add(k); return true; });
  // v10.9: chhoti akeli line ("Madhya Pradesh") jo kisi lambi pate ki line me poori likhi hai → nakal, hatao
  addr = addr.filter((s, i) => {
    const t = s.trim();
    if (!t || /\d/.test(t) || t.split(/\s+/).length > 3 || !/\p{L}{3}/u.test(t)) return true;
    return !addr.some((o, j) => j !== i && o.trim().length > t.length && dupInside(t, o));
  });
  return [...head, ...addr, ...tail].filter(Boolean).join("\n");
}

function validate(rawText, cleanedText) {
  rawText = normalizeRaw(rawText); // same normalizer — warna false "missing" errors aate hai

  const errors = [];
  const warnings = [];
  let lines = cleanedText.split("\n").map((l) => l.trim());

  const rawDigits = rawText.replace(/[\s,]/g, ""); // spaces/commas hata kar digit matching

  // --- Phone lines nikaalo (line 2 se jitni consecutive 10-digit lines hai) ---
  const phoneLines = [];
  let i = 1;
  while (i < lines.length && /^[6-9]\d{9}$/.test(lines[i].replace(/\D/g, "")) && lines[i].replace(/\D/g, "").length === 10) {
    phoneLines.push(lines[i].replace(/\D/g, ""));
    i++;
  }

  // FORMAT RULE: agar kisi line me 2 number "/" ke saath hai to alag lines me todo
  lines = lines.flatMap((l) => {
    const nums = l.match(/[6-9]\d{9}/g);
    if (nums && nums.length >= 2 && l.replace(/[6-9]\d{9}|[\s\/,]/g, "") === "") {
      return nums; // "98xxx / 92xxx" → do alag lines
    }
    return [l];
  });

  // --- CHECK 1: Har phone raw message me exist karta hai? ---
  const cleanPhones = (cleanedText.match(/[6-9]\d{9}/g) || []);
  for (const p of cleanPhones) {
    if (!rawDigits.includes(p)) errors.push(`📱 Phone ${p} raw address me NAHI mila`);
  }
  // --- CHECK 2: Raw ke saare phones output me hai? ---
  // Line-by-line extract karo — warna 2 alag lines ke numbers jud kar 20 digit ban jate hai
  // Footer/junk lines (👤/📦/ID/शिपिंग/ORD#/From) SKIP karo — unme Telegram ID hoti hai, phone nahi
  const rawPhoneSet = new Set();
  for (const line of rawText.split("\n")) {
    if (/^[👤📦🚚💰]|शिपिंग|\bORD\s*#|\(ID:\s*\d+\)|^(from|form|forum|frm|fram)\s*[:\-]?\s/iu.test(line.trim())) continue;
    const compact = line.replace(/[\s-]/g, "");
    for (const m of compact.matchAll(/(?<!\d)(?:91|0)?([6-9]\d{9})(?!\d)/g)) rawPhoneSet.add(m[1]);
  }
  const rawPhones = [...rawPhoneSet];
  for (const p of rawPhones) {
    if (!cleanPhones.includes(p)) errors.push(`📱 Raw ka phone ${p} output me MISSING hai`);
  }
  if (rawPhones.length === 0) warnings.push("📱 Raw me koi phone number nahi mila");

  // --- CHECK 3: Pincode ---
  const pinMatch = cleanedText.match(/(?<!\d)(\d{6})(?!\d)/g) || [];
  const pin = pinMatch.find((p) => !cleanPhones.some((ph) => ph.includes(p)));
  if (!pin) {
    errors.push("📮 Output me 6-digit pincode nahi mila");
  } else if (!rawDigits.includes(pin)) {
    errors.push(`📮 Pincode ${pin} raw address me NAHI mila`);
  }

  // --- CHECK 4: COD math ---
  const codLine = lines.find((l) => /\bCOD(?![A-Za-z])/i.test(l) && /\d/.test(l)); // v10.13: "PLUS CODE: 9CJH" COD nahi
  let codOut = null;
  if (codLine) {
    // "COD 1900-200=1700" ho to final (1700) lo, warna pehla number
    const outMath = codLine.match(/([\d,]+)\s*-\s*([\d,]+)\s*=\s*([\d,]+)/);
    codOut = outMath
      ? parseInt(outMath[3].replace(/,/g, ""))
      : parseInt(codLine.match(/\d[\d,]*/)[0].replace(/,/g, ""));
  }
  const rawCod = rawText.match(new RegExp(`(?<![A-Za-z])(?<!\\bpin\\s{0,3})(?:${COD_WORDS})(?![A-Za-z])[^\\d]*([\\d,]+)\\s*-\\s*([\\d,]+)\\s*[=\\-]\\s*([\\d,]+)`, "i"));
  const rawCodSimple = rawText.match(new RegExp(`(?<![A-Za-z])(?<!\\bpin\\s{0,3})(?:${COD_WORDS})(?![A-Za-z])[^\\d]*([\\d,]+)(?!\\s*g(?:m|ms|ram|rams)?\\b)`, "i"));
  // 🚨 COD amount raw me hi nahi mila → TURANT ERROR
  if (!rawCod && !rawCodSimple) {
    errors.push("💰 Raw address me COD amount NAHI mila — turant check karo!");
  }
  if (!codOut) {
    errors.push("💰 Output me COD line nahi mili");
  } else if (rawCod) {
    const a = parseInt(rawCod[1].replace(/,/g, ""));
    const b = parseInt(rawCod[2].replace(/,/g, ""));
    const c = parseInt(rawCod[3].replace(/,/g, ""));
    if (a - b !== c) warnings.push(`💰 Raw COD math galat hai: ${a}-${b}=${c}? (${a - b} hona chahiye)`);
    if (codOut !== c) errors.push(`💰 COD ${codOut} likha hai, raw me final ${c} hai`);
  } else if (rawCodSimple) {
    const c = parseInt(rawCodSimple[1].replace(/,/g, ""));
    if (codOut !== c) errors.push(`💰 COD ${codOut} likha hai, raw me ${c} hai`);
  }

  // --- CHECK 5: Weight ---
  const wtOut = cleanedText.match(/(\d+)\s*g\s*$/im);
  const wtRaw = rawText.match(/(\d+)[ \t]*g(m|ms|ram)?\b/i); // v10.4: sirf usi line me (agli line ka "Gram" weight nahi)
  if (wtOut && wtRaw && wtOut[1] !== wtRaw[1]) {
    errors.push(`⚖️ Weight ${wtOut[1]}g likha hai, raw me ${wtRaw[1]}g hai`);
  }
  // AI ne weight KHUD to nahi banaya? Output ka number raw me akela khada hona chahiye
  if (wtOut && !wtRaw && !new RegExp(`(?<!\\d)${wtOut[1]}(?!\\d)`).test(rawText)) {
    errors.push(`⚖️ Weight ${wtOut[1]}g output me hai lekin raw me KAHIN nahi — AI ne khud banaya lag raha hai!`);
  }

  // --- CHECK 6: Pincode → State verify ---
  if (pin) {
    const validStates = PIN_STATE[parseInt(pin.substring(0, 2))];
    if (validStates) {
      const stateOk = validStates.some((s) => cleanedText.toLowerCase().includes(s.toLowerCase()));
      if (!stateOk) warnings.push(`🗺️ Pincode ${pin} ke hisab se state "${validStates.join(" / ")}" hona chahiye`);
    }
  }

  return { lines, errors, warnings, cleaned: lines.join("\n") };
}

// ============================================================
//  3) GOOGLE SHEETS ENTRY
// ============================================================
// Google Sheets ki limit: 60 write/minute. Quota-error aaye to RUK kar dobara try karo
// (5 baar tak — 5s, 15s, 30s, 60s, 90s). Address kabhi kho na jaye.
async function appendOneRow(raw, cleaned, status, note) {
  const auth = new google.auth.JWT(
    GOOGLE_SERVICE_ACCOUNT_EMAIL,
    null,
    GOOGLE_PRIVATE_KEY,
    ["https://www.googleapis.com/auth/spreadsheets"]
  );
  const sheets = google.sheets({ version: "v4", auth });
  const now = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  const waits = [5000, 15000, 30000, 60000, 90000];

  for (let attempt = 0; attempt <= waits.length; attempt++) {
    try {
      await sheets.spreadsheets.values.append({
        spreadsheetId: SHEET_ID,
        range: `${SHEET_TAB}!A:E`,
        valueInputOption: "RAW",
        requestBody: { values: [[raw, cleaned, now, status, note || ""]] },
      });
      return; // ho gaya
    } catch (e) {
      const msg = String(e && e.message);
      const isQuota =
        /quota|rate limit|rateLimitExceeded|userRateLimitExceeded|429|500|503|backend/i.test(msg);
      if (!isQuota || attempt === waits.length) throw e;
      console.log(`⏳ Sheets quota — ${waits[attempt] / 1000}s ruk kar dobara try (${attempt + 1}/${waits.length})`);
      await sleep(waits[attempt]);
    }
  }
}

async function appendRowsToSheet(entries) {
  const auth = new google.auth.JWT(
    GOOGLE_SERVICE_ACCOUNT_EMAIL,
    null,
    GOOGLE_PRIVATE_KEY,
    ["https://www.googleapis.com/auth/spreadsheets"]
  );
  const sheets = google.sheets({ version: "v4", auth });
  const now = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_TAB}!A:D`,
    valueInputOption: "RAW",
    requestBody: { values: entries.map((e) => [e.raw, e.cleaned, now, e.status]) },
  });
}

// ============================================================
//  4) BOT HANDLERS — SILENT AUTO-SAVE
//  Address aaya → clean → verify → SEEDHA Sheet me.
//  Jawab SIRF do case me:
//    (1) PPD  → 🚫 batao, Sheet me save NAHI
//    (2) Phone/Pincode/COD MISSING → ⚠️ batao, Sheet me "CHECK" ke saath save
//  Baaki sab → bilkul chup, Sheet me "OK"
// ============================================================
bot.start((ctx) =>
  ctx.reply(
    "🙏 Serdiya Address Bot v10.14 (Auto-Save)\n\n" +
      "Bas address bhej do (TEXT ya PHOTO 📷) — main khud clean karke SEEDHA Sheet me daal dunga.\n\n" +
      "Jawab sirf tab aayega jab:\n" +
      "🚫 PPD parcel ho (save nahi hoga)\n" +
      "⚠️ Phone / Pincode / COD missing ho (Sheet me CHECK likha jayega)\n\n" +
      "🔁 Apna bheja message EDIT karo — sudhra version dobara Sheet me chala jayega.\n\n" +
      "🧹 /clearsheet — poori Sheet ka data hatao (pakka karne ke baad hi)."
  )
);

// ---------------- Address processing queue ----------------
const queue = [];
let working = false;

async function processQueue() {
  if (working) return;
  working = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      if (job.isFile) await handleFile(job.ctx, job.doc);
      else await handleAddress(job.ctx, job.raw, job.photo, job.isEdit);
    } catch (e) {
      console.error("Queue error:", e.message);
    }
    // 1.2s gap — Google Sheets ki 60 write/minute limit ke andar rehne ke liye
    if (queue.length) await sleep(1200);
  }
  working = false;
}

// Apna Telegram ID jaanne ke liye — ye SABKE liye chalta hai, taaki aap kisi ko
// /id bhejne ko bol kar uska ID lekar ADMIN_IDS me jod sako.
bot.command("id", (ctx) =>
  ctx.reply(
    `🆔 Aapka Telegram ID: ${ctx.from.id}\n` +
      (isAdmin(ctx) ? "✅ Aap ADMIN ho — aapke address Sheet me jayenge." :
        "🚫 Aap admin nahi ho — aapke message Sheet me NAHI jate.")
  )
);

// ============================================================
//  🧹 /clearsheet (v10.5) — POORI Sheet ka data hatao (header row 1 BACHI rahegi)
//  Galti se na ho, isliye 3 kadam:
//    1. /clearsheet (ya "शीट साफ करो") → bot gin kar batata hai "Sheet me N pate hai"
//    2. Aap N likh kar bhejte ho → [✅ OK] [❌ रद्द] button aate hai
//    3. OK dabane par hi data hatta hai
//  • Galat number → kuch nahi hatega, kaam radd
//  • 60 second me poora na hua → apne aap radd
//  • Sirf ADMIN, sirf bot ki PRIVATE chat me. ADMIN_IDS khali ho to ye command BAND hai.
//  • Pakka karne ke liye likha number ADDRESS nahi samjha jata, Sheet me nahi jata.
//  • OK dabate hi dobara ginti — beech me badli ho to kuch nahi hatega.
//  • Koi backup tab NAHI banta (aapne kaha tha).
// ============================================================
const CLEAR_TIMEOUT_MS = 60000;
const clearPending = new Map(); // userId → { step, n, chatId, token, expiresAt, timer }

function sheetsApi() {
  const auth = new google.auth.JWT(
    GOOGLE_SERVICE_ACCOUNT_EMAIL,
    null,
    GOOGLE_PRIVATE_KEY,
    ["https://www.googleapis.com/auth/spreadsheets"]
  );
  return google.sheets({ version: "v4", auth });
}
const tabRange = (r) => `'${String(SHEET_TAB).replace(/'/g, "''")}'!${r}`;

// Header (row 1) ke neeche jitni lines me kuch bhi likha hai — utne "pate"
async function countSheetRows() {
  const r = await sheetsApi().spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: tabRange("A2:ZZ") });
  const rows = (r && r.data && r.data.values) || [];
  return rows.filter((row) => (row || []).some((c) => String(c == null ? "" : c).trim() !== "")).length;
}

function endClear(userId) {
  const p = clearPending.get(userId);
  if (p && p.timer) clearTimeout(p.timer);
  clearPending.delete(userId);
}

async function startClear(ctx) {
  if (!isAdmin(ctx)) return skipNonAdmin(ctx);
  if (ADMIN_IDS.length === 0) {
    return tgRetry(() => ctx.reply("🔒 Ye command band hai — pehle Render me ADMIN_IDS set karo (apna ID /id se milega)."));
  }
  if (!ctx.chat || ctx.chat.type !== "private") {
    return tgRetry(() => ctx.reply("🔒 /clearsheet sirf bot ki PRIVATE chat me chalega, group me nahi."));
  }
  const userId = ctx.from.id;
  endClear(userId); // purana adhoora kaam ho to khatam
  let n;
  try {
    n = await countSheetRows();
  } catch (e) {
    return tgRetry(() => ctx.reply("⚠️ Sheet padh nahi paya — kuch nahi hata. (" + String(e && e.message).slice(0, 120) + ")"));
  }
  if (n === 0) return tgRetry(() => ctx.reply("✅ Sheet pehle se khali hai — hatane ko kuch nahi."));
  const token = Math.random().toString(36).slice(2, 10);
  const timer = setTimeout(() => {
    const p = clearPending.get(userId);
    if (!p || p.token !== token) return;
    clearPending.delete(userId);
    tgRetry(() => ctx.telegram.sendMessage(p.chatId, "⌛ 60 second poore — kaam radd, kuch nahi hata.")).catch(() => {});
  }, CLEAR_TIMEOUT_MS);
  clearPending.set(userId, { step: "count", n, chatId: ctx.chat.id, token, expiresAt: Date.now() + CLEAR_TIMEOUT_MS, timer });
  return tgRetry(() => ctx.reply(
    `🧹 शीट में ${n} पते हैं।\nपक्का करने के लिए नीचे ${n} लिखें और OK दबाएँ।\n\n(60 सेकंड में — गलत नंबर लिखा तो कुछ नहीं हटेगा)`
  ));
}

// Text aaya — kya ye /clearsheet ka "N" jawab hai? Haan to yahi sambhalo (address NAHI).
// true lautaya = message kha liya, address wala kaam mat chalao.
function handleClearReply(ctx) {
  const userId = ctx.from && ctx.from.id;
  const p = clearPending.get(userId);
  if (!p || p.step !== "count" || !ctx.chat || ctx.chat.id !== p.chatId) return false;
  const text = String(ctx.message.text || "").trim();
  if (text.startsWith("/")) return false; // dusri command — use mat khao
  // v10.6: sirf NUMBER hi jawab hai. Kuch aur aaya (jaise address) → saaf karna RADD,
  //        aur wo message aage NORMAL address ki tarah chalega (khoyega nahi).
  if (!/^\d+$/.test(text)) {
    endClear(userId);
    tgRetry(() => ctx.reply("🧹 Sheet saaf karna RADD — aapne number ki jagah dusra message bheja. Kuch nahi hata. (Ye message address ki tarah dekha jayega.)")).catch(() => {});
    return false;
  }
  if (Date.now() > p.expiresAt) {
    endClear(userId);
    tgRetry(() => ctx.reply("⌛ Samay khatam — kaam radd, kuch nahi hata.")).catch(() => {});
    return true;
  }
  if (text !== String(p.n)) {
    endClear(userId);
    tgRetry(() => ctx.reply(`❌ Number mel nahi khaya (${p.n} likhna tha) — kuch nahi hata, kaam radd.`)).catch(() => {});
    return true;
  }
  p.step = "confirm";
  tgRetry(() => ctx.reply(`⚠️ ${p.n} पते हटेंगे। पक्का?`, {
    reply_markup: { inline_keyboard: [[
      { text: "✅ OK", callback_data: `clr_ok:${p.token}` },
      { text: "❌ रद्द", callback_data: `clr_no:${p.token}` },
    ]] },
  })).catch(() => {});
  return true;
}

async function onClearButton(ctx) {
  const [, kya, token] = ctx.match;
  try { await ctx.answerCbQuery(); } catch (e) {}
  if (!isAdmin(ctx)) return skipNonAdmin(ctx); // dusre ka button — kuch nahi
  const userId = ctx.from.id;
  const p = clearPending.get(userId);
  const hatao = () => ctx.editMessageReplyMarkup(undefined).catch(() => {});
  if (!p || p.token !== token || p.step !== "confirm" || Date.now() > p.expiresAt) {
    if (p && p.token === token) endClear(userId);
    await hatao();
    return tgRetry(() => ctx.reply("⌛ Ye button purana hai — kuch nahi hata. Dobara /clearsheet bhejo."));
  }
  endClear(userId); // ek hi baar chale (do baar dabane par dobara nahi)
  await hatao();
  if (kya === "no") return tgRetry(() => ctx.reply("❌ Radd kiya — kuch nahi hata."));
  if (working || queue.length) {
    return tgRetry(() => ctx.reply("⏳ Abhi pate Sheet me save ho rahe hai — kuch nahi hata. Thodi der baad dobara /clearsheet bhejo."));
  }
  let ab;
  try {
    ab = await countSheetRows();
  } catch (e) {
    return tgRetry(() => ctx.reply("⚠️ Sheet padh nahi paya — kuch nahi hata. (" + String(e && e.message).slice(0, 120) + ")"));
  }
  if (ab !== p.n) {
    return tgRetry(() => ctx.reply(`⚠️ Ginti badal gayi (pehle ${p.n}, ab ${ab}) — kuch nahi hata. Dobara /clearsheet bhejo.`));
  }
  try {
    await sheetsApi().spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: tabRange("A2:ZZ") });
  } catch (e) {
    return tgRetry(() => ctx.reply("⚠️ Hatane me dikkat — Sheet khol kar dekh lo. (" + String(e && e.message).slice(0, 120) + ")"));
  }
  console.log(`🧹 Sheet saaf: ${p.n} rows hataye (by ${userId})`);
  return tgRetry(() => ctx.reply(`✅ ${p.n} पते हटाए। (ऊपर की हेडर लाइन बची है)`));
}

bot.command("clearsheet", startClear);
bot.hears(/^\s*(?:शीट|sheet)\s*(?:साफ़|साफ|saaf|saf|खाली|khali)\s*(?:करो|karo)\s*$/i, startClear);
bot.action(/^clr_(ok|no):([a-z0-9]+)$/, onClearButton);

bot.on("text", (ctx) => {
  if (!isAdmin(ctx)) return skipNonAdmin(ctx);
  if (handleClearReply(ctx)) return; // v10.5: /clearsheet ka pakka-number — address nahi
  const raw = ctx.message.text || "";
  if (raw.startsWith("/")) return; // commands ko chhodo
  if (!/\d/.test(raw) || raw.trim().split("\n").length < 2) return; // bakwas message skip
  queue.push({ ctx, raw });
  processQueue();
});

bot.on("photo", (ctx) => {
  if (!isAdmin(ctx)) return skipNonAdmin(ctx);
  const photos = ctx.message.photo;
  queue.push({ ctx, raw: null, photo: photos[photos.length - 1].file_id });
  processQueue();
});

// 📄 EXCEL / CSV FILE — PPD chat me, baaki sab Sheet me
bot.on("document", (ctx) => {
  if (!isAdmin(ctx)) return skipNonAdmin(ctx);
  const d = ctx.message.document || {};
  const naam = String(d.file_name || "").toLowerCase();
  if (!/\.(xlsx|csv)$/.test(naam)) {
    return tgRetry(() => ctx.reply("⚠️ Sirf .xlsx ya .csv file bhejo (address column A me)."));
  }
  queue.push({ ctx, isFile: true, doc: d });
  processQueue();
});

// Apna bheja message EDIT kiya → naya version dobara Sheet me
bot.on("edited_message", (ctx) => {
  if (!isAdmin(ctx)) return skipNonAdmin(ctx);
  const raw = ctx.editedMessage?.text;
  if (!raw || raw.startsWith("/")) return;
  queue.push({ ctx, raw, isEdit: true });
  processQueue();
});

// Admin ke alawa koi bhi — message BILKUL nahi padha jata, Sheet me kuch nahi jata.
// Sirf Render ke log me dikh jata hai ki kisne bheja tha.
function skipNonAdmin(ctx) {
  const u = ctx.from || {};
  const naam = [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || "?";
  console.log(`🚫 Admin nahi — andekha kiya: ${naam} (ID: ${u.id})`);
}

// ============================================================
//  MAIN — ek address ko poora process karke Sheet me daalo
// ============================================================
async function handleAddress(ctx, raw, photoFileId, isEdit) {
  // ---------- PHOTO: pehle vision se text nikaalo ----------
  if (photoFileId) {
    try {
      const link = await ctx.telegram.getFileLink(photoFileId);
      raw = await visionTranscribe(link.href);
    } catch (e) {
      return tgRetry(() =>
        ctx.reply("❌ Photo padhne me dikkat: " + e.message.substring(0, 120), {
          reply_parameters: { message_id: ctx.message.message_id },
        })
      );
    }
    if (!raw || !/\d{6}/.test(raw.replace(/\s/g, ""))) {
      return tgRetry(() =>
        ctx.reply("⚠️ Photo me address/pincode nahi mila. Saaf photo bhejo ya text me likho.", {
          reply_parameters: { message_id: ctx.message.message_id },
        })
      );
    }
  }

  const msgId = ctx.message?.message_id || ctx.editedMessage?.message_id;
  const replyTo = msgId ? { reply_parameters: { message_id: msgId } } : {};

  // ---------- 🚫 PPD — Sheet me KABHI nahi ----------
  if (/\bp\.?\s?p\.?\s?d\.?\b/i.test(raw) || /pre\s*-?\s*paid/i.test(raw)) {
    return tgRetry(() =>
      ctx.reply("🚫 <b>PPD (PREPAID) PARCEL</b>\n\nSheet me save NAHI kiya — ise alag handle karo 🙏", {
        parse_mode: "HTML",
        ...replyTo,
      })
    );
  }

  const r = await cleanOneAddress(raw);
  return await saveAndReply(ctx, raw, r.cleaned, r.errors, replyTo);
}

// ============================================================
//  EK ADDRESS SAAF KARO — yahi pipeline Telegram message aur
//  Excel file DONO istemal karte hai (ek hi jagah, do nakal nahi).
//  Ye function ctx ko haath nahi lagata — sirf saaf address lautata hai.
// ============================================================
async function cleanOneAddress(raw) {
  // ---------- STEP 1: Regex clean ----------
  let cleaned = regexParse(raw);
  // Devanagari TURANT Hinglish karo — taaki aage ka "AI ne kya hataya" check
  // Roman-vs-Roman ho aur Hindi lines chup-chaap gayab na ho jaaye
  if (/[\u0900-\u097F]/.test(cleaned)) cleaned = titleCaseHinglish(devToHinglish(cleaned));
  cleaned = splitNameAddress(cleaned); // v10.12: naam ki line me pata ho to alag karo (AI ki zarurat na pade)
  let { errors, warnings } = validate(raw, cleaned);

  // ---------- STEP 2: AI sirf MUSHKIL addresses pe ----------
  const hasIndicScript = /[\u0900-\u0D7F]/.test(cleaned);
  if (OPENAI_API_KEY && (errors.length > 0 || naamMashed(cleaned) || hasIndicScript)) {
    try {
      const aiRawOut = await geminiParse(raw);
      let gParsed = regexParse(aiRawOut);
      if (/[\u0900-\u097F]/.test(gParsed)) gParsed = titleCaseHinglish(devToHinglish(gParsed));
      const sc = scrubSenderFromCleaned(gParsed, raw); // AI ka banaya fake "Near <sender>" hatao
      if (sc.removed) gParsed = sc.text;
      // 🚨 AI ne jhootha District/State/PO gadha ho to hatao
      const fab = stripFabricatedLabels(gParsed, raw);
      gParsed = fab.text;

      const gRes = validate(raw, gParsed);
      const chk = aiMissingLines(cleaned, gParsed);
      // AI ne ASLI address ka hissa kha liya (Pushpak Courier Office jaisa)? To AI ka
      // version mat lo — regex wala safe rakho.
      const bigLoss = chk.lines.length > 0;
      if (gRes.errors.length <= errors.length && !bigLoss) {
        ({ errors, warnings, cleaned } = gRes);
        if (fab.removed.length) warnings.push(`AI ne khud gadha tha, hataya: ${fab.removed.join(" | ")}`);
      } else if (bigLoss) {
        warnings.push(`AI ne ye hata diya tha (${chk.lines.join(" | ")}) — isliye REGEX wala version rakha`);
      }
    } catch (e) {
      console.log("AI skip:", e.message);
    }
  }

  // ---------- STEP 2B: Devanagari BACHA ho to code se Hinglish (AI fail-safe) ----------
  if (/[\u0900-\u097F]/.test(cleaned)) {
    const before = cleaned;
    cleaned = devToHinglish(cleaned);
    cleaned = titleCaseHinglish(cleaned);
    if (before !== cleaned) console.log("🔤 Hindi → Hinglish (code se)");
  }

  // ---------- 🚨 GADHA HUA WEIGHT hatao (kisi bhi source se aaya ho) ----------
  {
    const fw = stripFakeWeight(cleaned, raw);
    if (fw.removed) {
      cleaned = fw.text;
      console.log("⚖️ Nakli weight hataya:", fw.removed);
    }
  }

  // ---------- STEP 3: Seekhe hue spelling-sudhaar lagao ----------
  {
    const la = applyLearning(cleaned);
    if (la.applied.length) cleaned = la.text;
  }

  // ---------- STEP 3b: Address ko 100 character me fit karo (v10.3) ----------
  // Booking ke time lamba address KAT jata hai. Naam / phone / pincode / COD / weight
  // ko haath nahi lagta — sirf beech ka ASLI address chhota hota hai, aur wo bhi
  // TABHI jab 100 se bada ho. (validate() upar hi ho chuka hai — poore address par.)
  {
    const fit = fitAddress(cleaned);
    if (fit !== cleaned) {
      const was = splitParts(cleaned).addr.join("\n").length;
      const now = splitParts(fit).addr.join("\n").length;
      console.log(`📏 Address chhota kiya: ${was} → ${now} chars`);
      cleaned = fit;
    }
  }

  return { cleaned, errors, warnings };
}

// ============================================================
//  📄 EXCEL / CSV FILE — ek-ek address saaf karke:
//      🚫 PPD  → CHAT me likhega (Sheet me KABHI nahi)
//      ✅ baaki → SEEDHA Sheet me
//  Beech-beech me "kitna hua" bata deta hai. Koi address chhuta
//  nahi — jo save na ho paye uski alag list aati hai.
// ============================================================
// Telegram HTML ke liye — sirf 3 akshar escape karne hote hai.
// (Markdown me address ka "[PPD]" ya "*" block TOD deta tha aur COPY button
//  gayab ho jata tha — isliye ab har jagah HTML hi istemal hota hai.)
const esc = (s) => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PPD_RE = /\bp\.?\s?p\.?\s?d\.?\b|pre\s*-?\s*paid/i;

async function handleFile(ctx, doc) {
  const naam = String(doc.file_name || "file");
  let rows;
  try {
    const link = await ctx.telegram.getFileLink(doc.file_id);
    const res = await fetch(link.href);
    if (!res.ok) throw new Error("download fail " + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    rows = /\.csv$/i.test(naam) ? csvColumnA(buf.toString("utf8")) : readColumnA(buf);
  } catch (e) {
    return tgRetry(() => ctx.reply("❌ File khul nahi payi: " + String(e.message).substring(0, 150)));
  }

  // Khali aur bahut chhoti lines hatao (header waghera)
  const list = rows
    .map((x) => String(x == null ? "" : x).trim())
    .filter((x) => x.length > 15 && /\d/.test(x));

  if (!list.length) {
    return tgRetry(() => ctx.reply("⚠️ File me koi address nahi mila (column A me address hone chahiye)."));
  }

  let note = null;
  try {
    note = await ctx.reply(`📄 <b>${esc(naam)}</b>\n\n${list.length} address mile — kaam shuru 🙏`, {
      parse_mode: "HTML",
    });
  } catch { /* chalne do */ }
  const edit = async (txt) => {
    if (!note) return false;
    try {
      await ctx.telegram.editMessageText(note.chat.id, note.message_id, undefined, txt, {
        parse_mode: "HTML",
      });
      return true;
    } catch { return false; } // same text ho to Telegram mana kar deta hai — koi baat nahi
  };
  // Markdown kabhi-kabhi fail hota hai (address me * _ ` ho to) —
  // tab SAADA text me bhej do, par message KABHI khona nahi chahiye.
  const bolo = async (txt) => {
    try { return await tgRetry(() => ctx.reply(txt, { parse_mode: "HTML" })); }
    catch { // HTML bhi fail ho jaye to SAADA text — message kabhi khona nahi chahiye
      try { return await tgRetry(() => ctx.reply(txt.replace(/<[^>]+>/g, ""))); }
      catch (e) { console.error("Reply fail:", e.message); } }
  };

  const ppd = [], fail = [];
  let saved = 0, check = 0;

  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    // 🚫 PPD — Sheet me KABHI nahi
    if (PPD_RE.test(raw)) {
      let saaf = raw;
      try { saaf = (await cleanOneAddress(raw)).cleaned; } catch { /* raw hi dikha do */ }
      ppd.push({ n: i + 1, text: saaf });
      continue;
    }
    try {
      const r = await cleanOneAddress(raw);
      const hard = r.errors.filter((e) =>
        /phone|pincode|COD amount|MISSING|NAHI mila|nahi mila/i.test(e)
      );
      if (twoPinNote(raw)) hard.push(twoPinNote(raw)); // v10.12
      hard.push(...extraNotes(raw, r.cleaned)); // v10.13
      await appendOneRow(raw, r.cleaned, hard.length ? "CHECK" : "OK",
        [...hard, packingNote(raw)].filter(Boolean).join(" | ").substring(0, 400)); // v10.11: packing note bhi
      saved++;
      if (hard.length) check++;
    } catch (e) {
      fail.push({ n: i + 1, why: String(e.message).substring(0, 80) });
      console.error(`File row ${i + 1} fail:`, e.message);
    }
    // Google Sheets ki 60 write/minute limit — wahi 1.2s ka gap
    if (i < list.length - 1) await sleep(1200);
    if ((i + 1) % 25 === 0) {
      await edit(`📄 <b>${esc(naam)}</b>\n\n⏳ ${i + 1}/${list.length} ho gaye…\n✅ Sheet: ${saved}   🚫 PPD: ${ppd.length}`);
    }
  }

  const summary =
    `📄 <b>${esc(naam)}</b> — <b>HO GAYA</b> ✅\n\n` +
    `कुल: ${list.length}\n` +
    `✅ Sheet me gaye: ${saved}${check ? `  (${check} पर CHECK लिखा है)` : ""}\n` +
    `🚫 PPD (Sheet में नहीं): ${ppd.length}` +
    (fail.length ? `\n❌ save नहीं हो पाए: ${fail.length}` : "");
  // Edit na ho paye to NAYA message bhejo — summary kabhi chhutni nahi chahiye
  if (!(await edit(summary))) await bolo(summary);

  // 🚫 PPD wale CHAT me — tukdo me (Telegram ki 4096 ki limit)
  if (ppd.length) {
    let buf = `🚫 <b>PPD (PREPAID) — ये Sheet में नहीं गए</b>\n<i>इनको अलग से handle करो 🙏</i>\n\n`;
    const flush = async () => { if (buf.trim()) await bolo(buf); buf = ""; };
    for (const p of ppd) {
      const block = `<b>Row ${p.n}</b>\n<pre>${esc(p.text)}</pre>\n`;
      if (buf.length + block.length > 3500) await flush();
      buf += block;
    }
    await flush();
  }

  if (fail.length) {
    const txt = esc(fail.map((f) => `• Row ${f.n}: ${f.why}`).join("\n")).substring(0, 3500);
    await bolo(`❌ <b>ये save नहीं हो पाए — दोबारा भेज दो</b>\n\n${txt}`);
  }
}

// ============================================================
//  SAAF ADDRESS ko Sheet me daalo aur (zarurat ho to) jawab do
// ============================================================
// v10.11: packing ka note ("Non transparent packing") pate se hat jata hai — isliye Sheet ke Note column me likho
function packingNote(raw) {
  // v10.13: "packing/packaging" shabd sirf COD ke BAAD wali line me note hai ("MAHARAJA PACKAGING" dukan ka naam hai);
  //          "transparent" kahin bhi. Hindi note ("...काली डिब्बे वाली नहीं भेजना") bhi.
  const ls = String(raw || "").split("\n").map((s) => s.trim());
  const ci = ls.findIndex((s) => /^(?:cod|c\.?o\.?d|cdo|payment)(?![A-Za-z])/i.test(s));
  const l = ls.find((s, i) => !/\d/.test(s) && !ADDRESS_HINT_RE.test(s) &&
    (/\b(?:non[\s-]*transparent|transparent)\b/i.test(s) ||
     ((ci === -1 || i > ci) && /\b(?:packing|packaging)\b/i.test(s)) ||
     (ci !== -1 && i > ci && /(?:डिब्बे|डिब्बा|पैकिंग|देखकर\s*भेज)/u.test(s))));
  return l ? "📦 Packing: " + l.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "").trim().substring(0, 80) : "";
}

// v10.12: reseller ne pate me DO alag pincode likhe ho ("...jaipur 303007" aur pin line 303006) —
//         bot pin line wala rakhta hai, par kaunsa sahi hai ye insaan dekhe → CHECK
function twoPinNote(raw) {
  const body = String(raw || "").split("👤")[0].split("\n")
    .filter((l) => !/^\s*cod\b/i.test(l) && !/\b(?:id|ord)\b/i.test(l)).join("\n")
    .replace(/[6-9]\d{4}\s?\d{5}/g, " ");
  const pins = [...new Set((body.match(/(?<![\d\/\-])[1-8]\d{5}(?![\d\/\-])/g) || []))];
  return pins.length > 1 ? "⚠️ दो पिन: " + pins.slice(0, 3).join(" / ") : "";
}

// v10.13: do aur jaanch jo Sheet me CHECK lagati hai (pate ko nahi badalti):
//   (1) pincode galat lagta hai (9xxxxx / jo India Post ki range me nahi) ya pate ka rajya pin se mel nahi khata
//   (2) COD ka hisaab galat (1500-100=1409)
function extraNotes(raw, cleaned) {
  const notes = [];
  const L = String(cleaned || "").split("\n").map((x) => x.trim());
  const pin = L.find((x) => /^\d{6}$/.test(x));
  if (pin) {
    const ok = PIN_STATE[parseInt(pin.substring(0, 2))];
    if (!ok) notes.push(`⚠️ पिन ${pin} गलत लगता है`);
    else {
      // rajya ke liye reseller ka pura pata bhi dekho (label par chhota karte waqt rajya hat jata hai)
      let R = [];
      try { R = devToHinglish(regexParse(String(raw || ""))).split("\n").map((x) => x.trim()); } catch (e) { R = []; }
      const said = ALL_STATES.filter((st) => [...L.slice(1), ...R.slice(1)].some((x) => !/^COD\b/i.test(x) &&
        new RegExp("(?:^|[\\s,(])" + st.replace(/[.*+?^${}()|[\]\\&]/g, "\\$&") + "\\s*[.)]?$", "i").test(x)));
      if (said.length && !said.some((st) => ok.includes(st))) notes.push(`⚠️ पिन ${pin} और राज्य ${said[0]} मेल नहीं खाते`);
    }
  }
  const cm = L.find((x) => /^COD\b/i.test(x));
  const m = cm && cm.match(/^COD\s+(\d+)\s*-\s*(\d+)\s*=\s*(\d+)\s*$/i);
  if (m && parseInt(m[1]) - parseInt(m[2]) !== parseInt(m[3])) notes.push(`⚠️ COD हिसाब गलत: ${m[1]}-${m[2]}=${m[3]}`);
  return notes;
}

async function saveAndReply(ctx, raw, cleaned, errors, replyTo) {
  // ---------- STEP 4: Sheet me SEEDHA save ----------
  // NOTE (v7.2): India Post pincode-milaan poori tarah BAND.
  // Reseller ka likha pincode hi final hai — bot na suggestion deta hai, na warning.
  const hardErrors = errors.filter((e) =>
    /phone|pincode|COD amount|MISSING|NAHI mila|nahi mila/i.test(e)
  );
  if (twoPinNote(raw)) hardErrors.push(twoPinNote(raw)); // v10.12
  hardErrors.push(...extraNotes(raw, cleaned)); // v10.13: pin-rajya / COD hisaab
  const status = hardErrors.length ? "CHECK" : "OK";
  const note = [...hardErrors, packingNote(raw)].filter(Boolean).join(" | ").substring(0, 400); // v10.11: packing note bhi

  try {
    await appendOneRow(raw, cleaned, status, note);
  } catch (e) {
    console.error("Sheet save fail:", e.message);
    const quota = /quota|rate limit|429/i.test(String(e && e.message));
    const msg = quota
      ? "⚠️ <b>Ye address Sheet me NAHI gaya</b> — Google ki limit lag gayi (ek minute me bahut saare address).\n\n🔁 Thodi der baad ise DOBARA bhej do."
      : "❌ <b>Sheet me save nahi ho paya:</b> " + esc(String(e.message).substring(0, 150)) + "\n\n🔁 Ise dobara bhej do.";
    return tgRetry(() => ctx.reply(msg, { parse_mode: "HTML", ...replyTo }));
  }

  // ---------- STEP 6: Jawab SIRF error pe ----------
  if (hardErrors.length) {
    let msg = "⚠️ <b>SHEET ME GAYA — LEKIN CHECK KARO:</b>\n\n";
    msg += esc(hardErrors.map((e) => "• " + e).join("\n"));
    msg += "\n\n<pre>" + esc(cleaned) + "</pre>";
    msg += "\n🔁 Sudharna ho to apna message EDIT kar do — naya version Sheet me chala jayega.";
    return tgRetry(() => ctx.reply(msg, { parse_mode: "HTML", ...replyTo }));
  }

  // Sab theek → BILKUL CHUP (koi reply nahi)
  console.log(`✅ Saved [${status}]: ${cleaned.split("\n")[0]}`);
}

const app = express();
app.get("/", (req, res) => res.send("Serdiya Address Bot v10.14 chal raha hai ✅"));
app.listen(process.env.PORT || 3000, () => console.log("Health server up"));

// Crash protection — koi bhi unhandled error process ko band NAHI karega
process.on("unhandledRejection", (e) => console.error("Unhandled rejection:", e?.message || e));
process.on("uncaughtException", (e) => console.error("Uncaught exception:", e?.message || e));

initLearning(); // Launch se PEHLE — 409 deploy-overlap aaye to bhi learning zaroor chale
bot.launch()
  .then(() => console.log("🤖 Serdiya Address Bot v10.14 MASTER LIVE — Auto-Save + Hinglish + anti-hallucination"))
  .catch((e) => console.log("⚠️ Launch me dikkat (deploy overlap — apne aap theek ho jata hai):", e.message));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
