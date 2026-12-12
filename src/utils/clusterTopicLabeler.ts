// Lightweight, zero-dependency client-side cluster auto-labeler from sampled Nostr posts.
// Detects cluster language via Unicode script ranges + author-weighted Latin stopword/diacritic scoring,
// and extracts distinctive topics via tiered author-weighted TF-IDF across clusters.

import { fetchAuthorSamplePosts, type SampledAuthorPost } from "./liveNostr";

export type DetectedLangCode =
  | "en"
  | "ja"
  | "zh"
  | "ko"
  | "pt"
  | "es"
  | "de"
  | "fr"
  | "it"
  | "cs"
  | "pl"
  | "nl"
  | "ru"
  | "ar"
  | "tr"
  | "fi"
  | "sv"
  | "id"
  | "th"
  | "he"
  | "hi"
  | "el";

export const LANG_DISPLAY_NAME: Record<DetectedLangCode, string> = {
  en: "English",
  ja: "Japanese",
  zh: "Chinese",
  ko: "Korean",
  pt: "Portuguese",
  es: "Spanish",
  de: "German",
  fr: "French",
  it: "Italian",
  cs: "Czech",
  pl: "Polish",
  nl: "Dutch",
  ru: "Russian",
  ar: "Arabic",
  tr: "Turkish",
  fi: "Finnish",
  sv: "Nordic",
  id: "Indonesian",
  th: "Thai",
  he: "Hebrew",
  hi: "Hindi",
  el: "Greek",
};

export interface ClusterSampleRequest {
  clusterId: number;
  size: number;
  authors: string[];
}

export interface ClusterTopicTerm {
  term: string;
  label: string;
  searchTag: string;
  score: number;
  authors: number;
  posts: number;
  fromHashtag: boolean;
  isCanonical: boolean;
}

export interface ClusterLanguageStat {
  code: DetectedLangCode;
  name: string;
  share: number;
  authors: number;
}

export interface ClusterTopicLabel {
  clusterId: number;
  label: string;
  language: DetectedLangCode | null;
  languageShare: number;
  languageBreakdown: ClusterLanguageStat[];
  topics: string[];
  topTerms: ClusterTopicTerm[];
  coreAuthors: string[];
  sampledAuthors: number;
  sampledPosts: number;
}

const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const NOSTR_BECH32_RE = /(?:nostr:)?(?:npub|nprofile|note|nevent|naddr|nsec|lnbc|lnurl)1[0-9a-z]+/gi;
const CASHU_OR_HEX_RE = /\bcashu[AB][A-Za-z0-9_-]{12,}\b|\b[0-9a-f]{24,}\b/gi;
const EMAIL_RE = /\S+@\S+\.\S+/g;
const INLINE_HASHTAG_RE = /(?:^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]{2,30})/gu;
const LATIN_WORD_RE = /\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*/gu;
const CJK_TOKEN_RE = /[\u30A1-\u30FA\u30FC]{2,12}|[\u4E00-\u9FFF]{2,6}/gu;

// High-precision function words for Latin-script language identification.
// Words marked in `strong` carry 2.2x weight; `common` carry 1.0x weight.
const LATIN_LANG_PROFILES: Record<
  Exclude<DetectedLangCode, "ja" | "zh" | "ko" | "ru" | "ar" | "th" | "he" | "hi" | "el">,
  { strong: Set<string>; common: Set<string>; diacriticRe?: RegExp }
> = {
  en: {
    strong: new Set([
      "the", "that", "this", "with", "from", "they", "their", "would", "there", "about",
      "which", "when", "what", "your", "have", "been", "were", "will", "just", "should",
      "could", "because", "people", "don't", "it's", "i'm", "you're", "isn't", "can't",
      "doesn't", "won't", "didn't", "that's", "there's", "they're", "we're",
    ]),
    common: new Set([
      "and", "for", "you", "not", "are", "but", "all", "can", "had", "was", "one", "our",
      "out", "who", "has", "how", "more", "some", "very", "into", "than", "then", "also",
    ]),
  },
  pt: {
    strong: new Set([
      "não", "nao", "você", "voce", "vocês", "voces", "isso", "está", "estão", "estao",
      "muito", "também", "tambem", "são", "sao", "pelo", "pela", "então", "entao", "hoje",
      "aqui", "ainda", "onde", "assim", "fazer", "tudo", "mesmo", "agora", "sempre",
      "brasil", "obrigado", "obrigada", "dinheiro", "pessoas", "melhor", "bom", "tarde",
      "noite", "nosso", "nossa", "alguém", "alguem", "ninguém", "ninguem",
    ]),
    common: new Set([
      "que", "para", "com", "uma", "mais", "como", "mas", "por", "dos", "das", "nos",
      "seu", "sua", "tem", "foi", "ser", "ter", "bem", "sobre", "quem", "quando", "porque",
      "dia", "pode", "vai", "vão", "era", "seja",
    ]),
    diacriticRe: /[ãõç]/g,
  },
  es: {
    strong: new Set([
      "pero", "más", "mas", "también", "tambien", "porque", "cuando", "donde", "dónde",
      "años", "quien", "quienes", "están", "estan", "estoy", "tiene", "tienen", "hacer",
      "puede", "pueden", "siempre", "ahora", "mucho", "mucha", "desde", "hasta", "gracias",
      "hola", "buenos", "buenas", "después", "despues", "mejor", "nuestro", "nuestra",
      "alguien", "nadie", "quiere", "quiero", "vamos",
    ]),
    common: new Set([
      "que", "para", "con", "una", "por", "los", "las", "del", "como", "está", "esto",
      "esta", "todo", "todos", "muy", "sobre", "sin", "hay", "son", "fue", "ser", "bien",
      "entre", "días", "dias", "hoy", "aquí", "aqui",
    ]),
    diacriticRe: /[ñ¿¡]/g,
  },
  de: {
    strong: new Set([
      "und", "nicht", "ich", "mit", "auf", "für", "fur", "eine", "einen", "einem", "einer",
      "auch", "sich", "aber", "noch", "wenn", "oder", "schon", "wir", "sind", "wird",
      "kann", "haben", "hat", "war", "werden", "mehr", "sehr", "hier", "immer", "danke",
      "gibt", "jetzt", "ganz", "weil", "einfach", "wirklich", "heute", "morgen", "gerade",
      "vielleicht", "natürlich", "eigentlich", "zwischen", "während", "sondern", "warum",
      "besser", "wäre", "hätte", "würde", "können", "müssen", "möchte", "zusammen", "guten",
    ]),
    common: new Set([
      "der", "die", "das", "den", "dem", "des", "ist", "ein", "von", "zu", "als", "wie",
      "aus", "bei", "nach", "über", "uber", "nur", "vor", "man", "doch", "mal", "also",
      "dann", "alles", "etwas", "nichts", "wieder", "schön",
    ]),
    diacriticRe: /[ßäöü]/g,
  },
  fr: {
    strong: new Set([
      "les", "des", "pour", "dans", "pas", "une", "avec", "mais", "plus", "tout", "vous",
      "nous", "cette", "sont", "fait", "être", "etre", "très", "tres", "aussi", "comme",
      "bien", "sans", "donc", "chez", "toujours", "merci", "bonjour", "c'est", "qu'il",
      "n'est", "j'ai", "d'un", "beaucoup", "vraiment", "jamais", "avoir", "faire", "quand",
      "pourquoi", "comment",
    ]),
    common: new Set([
      "est", "que", "qui", "sur", "par", "son", "ses", "aux", "ont", "peut", "même",
      "meme", "encore", "alors", "autre", "leurs", "votre", "notre", "elle", "ils", "rien",
    ]),
    diacriticRe: /[œêèàùç]/g,
  },
  it: {
    strong: new Set([
      "della", "delle", "degli", "dello", "sono", "questo", "questa", "questi", "queste",
      "anche", "molto", "perché", "perche", "più", "piu", "essere", "grazie", "ciao",
      "buongiorno", "sempre", "quindi", "tutto", "tutti", "fatto", "può", "puo", "hanno",
      "stato", "oggi", "ancora", "dopo", "prima",
    ]),
    common: new Set([
      "che", "non", "per", "con", "una", "come", "del", "nel", "nella", "sul", "sulla",
      "alla", "alle", "dal", "dalla", "tra", "fra", "dove", "quando", "bene",
    ]),
    diacriticRe: /[àèéìòù]/g,
  },
  cs: {
    strong: new Set([
      "jsou", "jsem", "není", "neni", "když", "kdyz", "nebo", "taky", "všechno", "vsechno",
      "jenom", "protože", "protoze", "ještě", "jeste", "tady", "bude", "bylo", "může",
      "muze", "který", "ktery", "která", "ktera", "velmi", "dobrý", "dobry", "díky", "diky",
      "ahoj", "právě", "takže", "vůbec", "pořád", "nikdy", "vždycky", "dnes",
    ]),
    common: new Set([
      "ale", "pro", "tak", "jen", "jak", "kde", "kdo", "pak", "už", "uz", "pod", "nad",
      "před", "pred", "mezi", "jsme", "jste", "mají", "maji", "jako", "tom", "ten",
    ]),
    diacriticRe: /[řěůčšžťďň]/g,
  },
  pl: {
    strong: new Set([
      "się", "sie", "jest", "tylko", "bardzo", "może", "moze", "przez", "jako", "który",
      "ktory", "która", "ktora", "wszystko", "będzie", "bedzie", "teraz", "tutaj", "już",
      "juz", "jeszcze", "nigdy", "zawsze", "dziękuję", "dziekuje", "dobry", "czyli",
    ]),
    common: new Set([
      "nie", "ale", "jak", "tak", "czy", "dla", "nad", "pod", "przy", "bez", "tym",
      "ten", "tej", "tego", "tam", "kto", "gdzie", "kiedy", "oraz", "też", "tez",
    ]),
    diacriticRe: /[łąęśźćżń]/g,
  },
  nl: {
    strong: new Set([
      "het", "een", "niet", "voor", "zijn", "maar", "ook", "naar", "deze", "hebben",
      "wordt", "worden", "waar", "meer", "heel", "nog", "wel", "alles", "altijd", "goed",
      "dank", "bedankt", "toch", "eigenlijk", "omdat", "wanneer", "iedereen", "vandaag",
    ]),
    common: new Set([
      "van", "dat", "met", "bij", "aan", "uit", "over", "door", "tot", "dan", "als",
      "wat", "wie", "hoe", "ons", "hun", "zij", "wij", "jij", "mijn", "jouw",
    ]),
  },
  tr: {
    strong: new Set([
      "için", "icin", "çok", "cok", "daha", "olarak", "gibi", "kadar", "sonra", "değil",
      "degil", "olan", "olanlar", "şimdi", "simdi", "nasıl", "nasil", "neden", "büyük",
      "buyuk", "güzel", "guzel", "teşekkür", "herkes", "bugün", "bugun", "türkiye",
    ]),
    common: new Set([
      "bir", "ama", "veya", "ile", "bu", "şu", "ben", "sen", "biz", "siz", "var",
      "yok", "her", "hiç", "hic", "bile", "hem", "artık", "artik", "sadece",
    ]),
    diacriticRe: /[ğşışİ]/g,
  },
  fi: {
    strong: new Set([
      "että", "etta", "mutta", "kuin", "myös", "myos", "vain", "vielä", "viela", "niin",
      "tämä", "tama", "olla", "siitä", "siita", "kanssa", "hyvin", "paljon", "kaikki",
      "kiitos", "suomi", "tässä", "tassa", "mitä", "mita", "mikä", "mika", "koska",
    ]),
    common: new Set([
      "kun", "jos", "tai", "sen", "hän", "han", "nyt", "oli", "ole", "ovat", "ei",
      "olen", "olet", "me", "te", "he", "se", "ne", "täällä", "taalla", "hyvä",
    ]),
    diacriticRe: /[äö]/g,
  },
  sv: {
    strong: new Set([
      "och", "att", "inte", "för", "for", "med", "som", "är", "har", "jag", "eller",
      "också", "ocksa", "bara", "alla", "mycket", "bra", "tack", "från", "fran", "varför",
      "ikke", "hvordan", "dette", "også", "jeg", "skal", "være",
    ]),
    common: new Set([
      "det", "den", "ett", "på", "pa", "av", "till", "om", "men", "kan", "ska", "vid",
      "här", "där", "dar", "nu", "ut", "upp", "ner", "hos", "mot", "under",
    ]),
    diacriticRe: /[åäöæø]/g,
  },
  id: {
    strong: new Set([
      "yang", "tidak", "untuk", "dengan", "dari", "akan", "bisa", "saya", "juga", "atau",
      "sudah", "belum", "karena", "kalau", "tetapi", "tapi", "hanya", "masih", "sangat",
      "semua", "banyak", "terima", "kasih", "selamat", "pagi", "indonesia",
    ]),
    common: new Set([
      "dan", "ini", "itu", "ada", "di", "ke", "pada", "oleh", "lagi", "saja", "kita",
      "kami", "mereka", "kamu", "anda", "dia", "apa", "siapa", "bagaimana",
    ]),
  },
};

const LATIN_LANG_ENTRIES = Object.entries(LATIN_LANG_PROFILES) as [
  Exclude<DetectedLangCode, "ja" | "zh" | "ko" | "ru" | "ar" | "th" | "he" | "hi" | "el">,
  (typeof LATIN_LANG_PROFILES)["en"],
][];

// Broad stopword & generic social/internet filler filter so topics stay concrete and meaningful.
const STOPWORDS = new Set<string>([
  // English function words, contractions & generic conversational verbs/adjectives
  "able", "about", "above", "actually", "address", "after", "again", "against", "almost",
  "already", "also", "always", "among", "another", "anyone", "anything", "arent", "around",
  "asked", "attack", "away", "back", "based", "because", "become", "been", "before", "being",
  "believe", "best", "better", "between", "both", "bring", "build", "building", "built",
  "call", "called", "came", "cannot", "cant", "change", "changed", "changes", "check",
  "close", "closed", "come", "comes", "coming", "control", "could", "couldn", "couldnt",
  "create", "created", "current", "daily", "days", "didn", "didnt", "different", "does",
  "doesn", "doesnt", "doing", "done", "dont", "down", "during", "each", "early", "easy",
  "either", "else", "enough", "entire", "even", "ever", "every", "everyone", "everything",
  "example", "extension", "fact", "feel", "feeling", "find", "fine", "first", "found",
  "from", "full", "getting", "give", "given", "goes", "going", "gone", "good", "great",
  "guess", "happen", "happened", "happy", "hard", "hasnt", "have", "havent", "having",
  "hear", "heard", "hello", "help", "here", "high", "home", "hope", "hour", "hours",
  "however", "idea", "ideas", "important", "indeed", "inside", "instead", "interesting",
  "into", "isnt", "issue", "issues", "itself", "just", "keep", "kind", "knew", "know",
  "knowing", "known", "knows", "large", "last", "late", "later", "least", "leave", "left",
  "less", "lets", "level", "life", "like", "liked", "likely", "line", "link", "little",
  "live", "living", "lmao", "local", "long", "look", "looking", "looks", "lots", "love",
  "loved", "made", "main", "major", "make", "makes", "making", "many", "matter", "maybe",
  "mean", "means", "might", "million", "mind", "mine", "minutes", "miss", "moment", "month",
  "months", "more", "morning", "most", "much", "must", "myself", "name", "near", "need",
  "needed", "needs", "never", "next", "nice", "night", "nobody", "none", "nothing", "number",
  "often", "okay", "once", "ones", "only", "open", "order", "original", "other", "others",
  "otherwise", "ours", "ourselves", "outside", "over", "part", "past", "people", "person",
  "place", "plan", "play", "please", "point", "possible", "power", "practical", "present",
  "presented", "pretty", "probably", "problem", "problems", "project", "protect", "public",
  "put", "question", "quick", "quite", "rather", "read", "reading", "ready", "real", "really",
  "reason", "release", "released", "remember", "remote", "right", "said", "same", "saying",
  "says", "scruple", "second", "seeing", "seem", "seems", "seen", "send", "sense", "several",
  "share", "shared", "should", "shouldn", "shouldnt", "show", "shown", "shows", "side",
  "simple", "since", "single", "small", "some", "somebody", "someone", "something",
  "sometimes", "soon", "sorry", "sort", "sound", "sounds", "start", "started", "starting",
  "state", "stay", "still", "stop", "story", "stuff", "such", "super", "support", "sure",
  "system", "take", "taken", "takes", "taking", "talk", "talking", "tell", "telling",
  "than", "thank", "thanks", "that", "thats", "their", "theirs", "them", "themselves",
  "then", "there", "theres", "these", "they", "theyre", "thing", "things", "think",
  "thinking", "thinks", "this", "those", "though", "thought", "thousand", "three", "through",
  "time", "times", "today", "together", "told", "tomorrow", "tonight", "took", "total",
  "tried", "true", "truly", "trying", "turn", "turns", "twice", "under", "understand",
  "unless", "until", "upon", "used", "user", "users", "using", "usually", "version", "very",
  "wait", "waiting", "want", "wanted", "wants", "wasnt", "watch", "watching", "water",
  "ways", "week", "weeks", "welcome", "well", "went", "were", "werent", "what", "whatever",
  "whats", "when", "where", "whether", "which", "while", "whole", "whom", "whose", "will",
  "wish", "with", "within", "without", "wont", "word", "words", "work", "worked", "working",
  "works", "world", "worth", "would", "wouldn", "wouldnt", "write", "writing", "wrong",
  "yeah", "year", "years", "yesterday", "youll", "young", "your", "youre", "yours",
  "yourself", "youve",
  // Nostr / social-media / web boilerplate
  "nostr", "nostrich", "nostriches", "goodmorning", "goodnight", "gm", "gn", "zap", "zaps",
  "zapped", "zapping", "post", "posts", "posted", "posting", "note", "notes", "reply",
  "replies", "repost", "reposted", "quote", "quoted", "thread", "follow", "followed",
  "following", "follower", "followers", "profile", "relay", "relays", "client", "clients",
  "feed", "feeds", "timeline", "hashtag", "hashtags", "image", "images", "video", "videos",
  "photo", "photos", "picture", "pictures", "media", "file", "files", "http", "https",
  "www", "com", "org", "net", "html", "webp", "jpeg", "jpg", "png", "gif", "mp4", "mov",
  "youtube", "youtu", "twitter", "tweet", "tweets", "primal", "damus", "amethyst", "snort",
  "coracle", "iris", "yakihonne", "jumble", "blossom", "nostrbuild", "npub", "nevent",
  "nsfw", "test", "testing", "bot", "bots", "rss", "update", "updated", "updates", "live",
  "click", "join", "free", "page", "site", "website", "channel", "group", "internet",
  "online", "network", "account", "accounts", "platform", "social", "app", "apps",
  "asknostr", "pleb", "plebs", "nostrarmy", "zapathon", "nostrica", "nostrplebs",
  // Common non-English stopwords & filler
  "para", "como", "mais", "muito", "isso", "aqui", "hoje", "tudo", "mesmo", "agora",
  "sempre", "ainda", "onde", "assim", "fazer", "pode", "podem", "quem", "quando", "porque",
  "sobre", "pelo", "pela", "então", "entao", "também", "tambem", "você", "voce", "vocês",
  "está", "esta", "estão", "estao", "obrigado", "obrigada", "gente", "coisa", "coisas",
  "pessoa", "pessoas", "mundo", "tempo", "dias", "anos", "vida", "bom", "boa", "dia",
  "noite", "tarde", "bem", "melhor", "grande", "novo", "nova", "mas", "não", "nao",
  "pero", "todo", "todos", "todas", "tiene", "tienen", "hacer", "puede", "pueden", "desde",
  "hasta", "gracias", "hola", "buenos", "buenas", "días", "noche", "mucho", "mucha",
  "muchos", "ahora", "aquí", "esto", "este", "estos", "estas", "quien", "quienes", "donde",
  "dónde", "años", "cosa", "cosas", "tiempo", "después", "despues", "entre",
  "nicht", "auch", "sich", "aber", "noch", "wenn", "oder", "schon", "sind", "wird",
  "kann", "haben", "werden", "mehr", "sehr", "hier", "immer", "danke", "guten", "morgen",
  "heute", "alles", "etwas", "nichts", "eine", "einen", "einem", "einer", "eines", "dieser",
  "diese", "dieses", "dann", "doch", "nach", "über", "uber", "unter", "durch", "gegen",
  "ohne", "wieder", "schön", "gut", "gute", "welt", "leute", "zeit", "jahr", "jahre",
  "gibt", "jetzt", "ganz", "weil", "einfach", "wirklich", "gerade", "vielleicht", "natürlich",
  "eigentlich", "zwischen", "während", "sondern", "warum", "besser", "wäre", "hätte",
  "würde", "können", "müssen", "möchte", "zusammen", "also",
  "pour", "dans", "avec", "mais", "plus", "tout", "tous", "toute", "toutes", "vous", "nous",
  "cette", "sont", "fait", "être", "etre", "très", "tres", "aussi", "comme", "bien", "sans",
  "donc", "chez", "toujours", "merci", "bonjour", "salut", "encore", "alors", "autre",
  "autres", "leurs", "votre", "notre", "elle", "elles", "peut", "même", "meme", "rien",
  "quoi", "quand", "comment", "pourquoi", "temps", "monde", "gens", "jour", "jours",
  "beaucoup", "vraiment", "jamais", "avoir", "faire",
  "della", "delle", "degli", "dello", "sono", "questo", "questa", "questi", "queste",
  "anche", "molto", "perché", "perche", "essere", "grazie", "ciao", "buongiorno", "sempre",
  "quindi", "tutto", "tutti", "fatto", "hanno", "stato", "stati", "dove", "quando", "bene",
  "oggi", "mondo", "anno", "anni", "giorno", "giorni", "ancora", "dopo", "prima",
  "jsou", "jsem", "není", "neni", "když", "kdyz", "nebo", "taky", "všechno", "vsechno",
  "jenom", "protože", "protoze", "ještě", "jeste", "tady", "bude", "bylo", "může", "muze",
  "který", "ktery", "která", "ktera", "velmi", "dobrý", "dobry", "díky", "diky", "ahoj",
  "právě", "takže", "vůbec", "pořád", "nikdy", "vždycky", "dnes",
  "jest", "tylko", "bardzo", "może", "moze", "przez", "jako", "który", "ktory", "która",
  "wszystko", "będzie", "bedzie", "teraz", "tutaj", "jeszcze", "nigdy", "zawsze", "dziekuje",
  "niet", "voor", "zijn", "maar", "naar", "deze", "hebben", "wordt", "worden", "waar",
  "heel", "altijd", "goed", "dank", "bedankt", "toch", "eigenlijk", "omdat", "wanneer",
  "iedereen", "vandaag", "goede",
  "için", "icin", "daha", "olarak", "gibi", "kadar", "sonra", "değil", "degil", "olan",
  "şimdi", "simdi", "nasıl", "nasil", "neden", "büyük", "güzel", "herkes", "bugün",
  "että", "etta", "mutta", "kuin", "myös", "myos", "vain", "vielä", "viela", "niin",
  "tämä", "tama", "olla", "siitä", "siita", "kanssa", "hyvin", "paljon", "kaikki", "kiitos",
  "inte", "också", "ocksa", "bara", "alla", "mycket", "tack", "från", "fran", "varför",
  "ikke", "hvordan", "dette", "også", "skal", "være",
  "yang", "tidak", "untuk", "dengan", "dari", "akan", "bisa", "saya", "juga", "atau",
  "sudah", "belum", "karena", "kalau", "tetapi", "tapi", "hanya", "masih", "sangat",
  "semua", "banyak", "terima", "kasih", "selamat", "pagi",
  // Common Japanese generic conversational tokens
  "おはよう", "おはようございます", "こんにちは", "こんばんは", "ありがとう", "ありがとうございます",
  "おやすみ", "おやすみなさい", "よろしく", "お願いします", "今日", "明日", "昨日", "今週",
  "先週", "今年", "去年", "毎日", "本当", "自分", "みんな", "時間", "仕事", "感じ",
  "気持", "大丈夫", "最近", "今回", "最初", "最後", "普通", "問題", "必要", "可能",
  "確認", "投稿", "返信", "フォロー", "リポスト", "テスト", "更新", "ノスター",
]);

// Curated high-precision interest & community taxonomy (supports multilingual terms and Nostr slang).
// Canonical topics work cleanly in BOTH plain post text and hashtags without false positives from
// everyday English verbs/adjectives.
const TOPIC_CANONICAL: Record<string, { key: string; label: string }> = {
  // Bitcoin & Monetary Tech
  btc: { key: "bitcoin", label: "Bitcoin" },
  bitcoin: { key: "bitcoin", label: "Bitcoin" },
  bitcoiner: { key: "bitcoin", label: "Bitcoin" },
  bitcoiners: { key: "bitcoin", label: "Bitcoin" },
  sats: { key: "bitcoin", label: "Bitcoin" },
  satoshi: { key: "bitcoin", label: "Bitcoin" },
  satoshis: { key: "bitcoin", label: "Bitcoin" },
  hodl: { key: "bitcoin", label: "Bitcoin" },
  stacking: { key: "bitcoin", label: "Bitcoin" },
  plebchain: { key: "bitcoin", label: "Bitcoin" },
  bitcoinstandard: { key: "bitcoin", label: "Bitcoin" },
  mempool: { key: "self-custody", label: "Self-Custody" },
  utxo: { key: "self-custody", label: "Self-Custody" },
  selfcustody: { key: "self-custody", label: "Self-Custody" },
  coldcard: { key: "self-custody", label: "Self-Custody" },
  multisig: { key: "self-custody", label: "Self-Custody" },
  seedphrase: { key: "self-custody", label: "Self-Custody" },
  coinjoin: { key: "self-custody", label: "Self-Custody" },
  hardwarewallet: { key: "self-custody", label: "Self-Custody" },
  sparrow: { key: "self-custody", label: "Self-Custody" },
  bitbox: { key: "self-custody", label: "Self-Custody" },
  lightning: { key: "lightning", label: "Lightning" },
  lightningnetwork: { key: "lightning", label: "Lightning" },
  bolt11: { key: "lightning", label: "Lightning" },
  bolt12: { key: "lightning", label: "Lightning" },
  lnd: { key: "lightning", label: "Lightning" },
  phoenix: { key: "lightning", label: "Lightning" },
  alby: { key: "lightning", label: "Lightning" },
  ecash: { key: "ecash", label: "Ecash" },
  cashu: { key: "ecash", label: "Ecash" },
  fedimint: { key: "ecash", label: "Ecash" },
  mining: { key: "mining", label: "Mining" },
  miner: { key: "mining", label: "Mining" },
  miners: { key: "mining", label: "Mining" },
  hashrate: { key: "mining", label: "Mining" },
  bitaxe: { key: "mining", label: "Mining" },
  asic: { key: "mining", label: "Mining" },
  monero: { key: "monero", label: "Monero" },
  xmr: { key: "monero", label: "Monero" },
  ethereum: { key: "crypto", label: "Crypto" },
  solana: { key: "crypto", label: "Crypto" },
  crypto: { key: "crypto", label: "Crypto" },
  defi: { key: "crypto", label: "Crypto" },

  // Dev, Software, Open Source, Linux, Security, AI
  devstr: { key: "dev", label: "Dev" },
  nostrdev: { key: "dev", label: "Dev" },
  github: { key: "dev", label: "Dev" },
  opensource: { key: "dev", label: "Dev" },
  foss: { key: "dev", label: "Dev" },
  software: { key: "dev", label: "Dev" },
  developer: { key: "dev", label: "Dev" },
  developers: { key: "dev", label: "Dev" },
  programming: { key: "dev", label: "Dev" },
  coding: { key: "dev", label: "Dev" },
  compiler: { key: "dev", label: "Dev" },
  protocol: { key: "dev", label: "Dev" },
  protocols: { key: "dev", label: "Dev" },
  rust: { key: "rust", label: "Rust" },
  rustlang: { key: "rust", label: "Rust" },
  python: { key: "dev", label: "Dev" },
  typescript: { key: "dev", label: "Dev" },
  javascript: { key: "dev", label: "Dev" },
  golang: { key: "dev", label: "Dev" },
  linux: { key: "linux", label: "Linux" },
  nixos: { key: "linux", label: "Linux" },
  debian: { key: "linux", label: "Linux" },
  ubuntu: { key: "linux", label: "Linux" },
  archlinux: { key: "linux", label: "Linux" },
  fedora: { key: "linux", label: "Linux" },
  kernel: { key: "linux", label: "Linux" },
  selfhosted: { key: "self-hosting", label: "Self-Hosting" },
  selfhost: { key: "self-hosting", label: "Self-Hosting" },
  homelab: { key: "self-hosting", label: "Self-Hosting" },
  docker: { key: "self-hosting", label: "Self-Hosting" },
  umbrel: { key: "self-hosting", label: "Self-Hosting" },
  start9: { key: "self-hosting", label: "Self-Hosting" },
  privacy: { key: "privacy", label: "Privacy" },
  encryption: { key: "privacy", label: "Privacy" },
  encrypted: { key: "privacy", label: "Privacy" },
  grapheneos: { key: "privacy", label: "Privacy" },
  tor: { key: "privacy", label: "Privacy" },
  vpn: { key: "privacy", label: "Privacy" },
  cypherpunk: { key: "privacy", label: "Privacy" },
  surveillance: { key: "privacy", label: "Privacy" },
  security: { key: "security", label: "Security" },
  infosec: { key: "security", label: "Security" },
  cryptography: { key: "security", label: "Security" },
  malware: { key: "security", label: "Security" },
  meshtastic: { key: "mesh-radio", label: "Mesh & Radio" },
  lora: { key: "mesh-radio", label: "Mesh & Radio" },
  hamradio: { key: "mesh-radio", label: "Mesh & Radio" },
  ai: { key: "ai", label: "AI" },
  llm: { key: "ai", label: "AI" },
  llms: { key: "ai", label: "AI" },
  openai: { key: "ai", label: "AI" },
  claude: { key: "ai", label: "AI" },
  anthropic: { key: "ai", label: "AI" },
  chatgpt: { key: "ai", label: "AI" },
  ollama: { key: "ai", label: "AI" },
  agentic: { key: "ai", label: "AI" },
  deepseek: { key: "ai", label: "AI" },
  quantum: { key: "science", label: "Science" },

  // Visual Arts, Photography, Music, Media, Podcasts, Books
  photostr: { key: "photography", label: "Photography" },
  photography: { key: "photography", label: "Photography" },
  photographer: { key: "photography", label: "Photography" },
  photographers: { key: "photography", label: "Photography" },
  camera: { key: "photography", label: "Photography" },
  lens: { key: "photography", label: "Photography" },
  fotografia: { key: "photography", label: "Photography" },
  fotografie: { key: "photography", label: "Photography" },
  monochrome: { key: "photography", label: "Photography" },
  artstr: { key: "art", label: "Art" },
  art: { key: "art", label: "Art" },
  arts: { key: "art", label: "Art" },
  artwork: { key: "art", label: "Art" },
  artist: { key: "art", label: "Art" },
  artists: { key: "art", label: "Art" },
  painting: { key: "art", label: "Art" },
  drawing: { key: "art", label: "Art" },
  illustration: { key: "art", label: "Art" },
  sketch: { key: "art", label: "Art" },
  arte: { key: "art", label: "Art" },
  kunst: { key: "art", label: "Art" },
  design: { key: "design", label: "Design" },
  ux: { key: "design", label: "Design" },
  typography: { key: "design", label: "Design" },
  musicstr: { key: "music", label: "Music" },
  tunestr: { key: "music", label: "Music" },
  music: { key: "music", label: "Music" },
  musica: { key: "music", label: "Music" },
  musik: { key: "music", label: "Music" },
  musician: { key: "music", label: "Music" },
  album: { key: "music", label: "Music" },
  song: { key: "music", label: "Music" },
  songs: { key: "music", label: "Music" },
  guitar: { key: "music", label: "Music" },
  piano: { key: "music", label: "Music" },
  vinyl: { key: "music", label: "Music" },
  concert: { key: "music", label: "Music" },
  wavlake: { key: "music", label: "Music" },
  podcast: { key: "podcasts", label: "Podcasts" },
  podcasts: { key: "podcasts", label: "Podcasts" },
  podcasting: { key: "podcasts", label: "Podcasts" },
  episode: { key: "podcasts", label: "Podcasts" },
  episodes: { key: "podcasts", label: "Podcasts" },
  fountain: { key: "podcasts", label: "Podcasts" },
  v4v: { key: "podcasts", label: "Podcasts" },
  value4value: { key: "podcasts", label: "Podcasts" },
  radio: { key: "radio", label: "Radio" },
  bookstr: { key: "books", label: "Books" },
  books: { key: "books", label: "Books" },
  novel: { key: "books", label: "Books" },
  poetry: { key: "books", label: "Books" },
  literature: { key: "books", label: "Books" },
  cinema: { key: "film", label: "Film" },
  movie: { key: "film", label: "Film" },
  movies: { key: "film", label: "Film" },
  film: { key: "film", label: "Film" },
  documentary: { key: "film", label: "Film" },
  comics: { key: "comics", label: "Comics" },
  webcomic: { key: "comics", label: "Comics" },
  anime: { key: "anime", label: "Anime" },
  manga: { key: "anime", label: "Anime" },
  gamestr: { key: "gaming", label: "Gaming" },
  gaming: { key: "gaming", label: "Gaming" },
  gamer: { key: "gaming", label: "Gaming" },
  nintendo: { key: "gaming", label: "Gaming" },
  minecraft: { key: "gaming", label: "Gaming" },
  chess: { key: "chess", label: "Chess" },
  memestr: { key: "memes", label: "Memes" },
  meme: { key: "memes", label: "Memes" },
  memes: { key: "memes", label: "Memes" },

  // Food, Coffee, Gardening, Homesteading, Outdoors, Animals
  grownostr: { key: "gardening", label: "Gardening" },
  garden: { key: "gardening", label: "Gardening" },
  gardening: { key: "gardening", label: "Gardening" },
  homestead: { key: "gardening", label: "Gardening" },
  homesteading: { key: "gardening", label: "Gardening" },
  permaculture: { key: "gardening", label: "Gardening" },
  harvest: { key: "gardening", label: "Gardening" },
  seeds: { key: "gardening", label: "Gardening" },
  plants: { key: "gardening", label: "Gardening" },
  farming: { key: "gardening", label: "Gardening" },
  farm: { key: "gardening", label: "Gardening" },
  chickens: { key: "gardening", label: "Gardening" },
  foodstr: { key: "food", label: "Food" },
  food: { key: "food", label: "Food" },
  cooking: { key: "food", label: "Food" },
  recipe: { key: "food", label: "Food" },
  recipes: { key: "food", label: "Food" },
  steak: { key: "food", label: "Food" },
  beef: { key: "food", label: "Food" },
  sourdough: { key: "food", label: "Food" },
  baking: { key: "food", label: "Food" },
  bbq: { key: "food", label: "Food" },
  coffeestr: { key: "coffee", label: "Coffee" },
  coffeechain: { key: "coffee", label: "Coffee" },
  coffee: { key: "coffee", label: "Coffee" },
  espresso: { key: "coffee", label: "Coffee" },
  cafe: { key: "coffee", label: "Coffee" },
  kaffee: { key: "coffee", label: "Coffee" },
  beer: { key: "food", label: "Food" },
  wine: { key: "food", label: "Food" },
  catstr: { key: "cats", label: "Cats" },
  cats: { key: "cats", label: "Cats" },
  kitten: { key: "cats", label: "Cats" },
  dogstr: { key: "dogs", label: "Dogs" },
  dogs: { key: "dogs", label: "Dogs" },
  puppy: { key: "dogs", label: "Dogs" },
  naturestr: { key: "nature", label: "Nature" },
  hiking: { key: "nature", label: "Nature" },
  outdoors: { key: "nature", label: "Nature" },
  mountain: { key: "nature", label: "Nature" },
  mountains: { key: "nature", label: "Nature" },
  forest: { key: "nature", label: "Nature" },
  wildlife: { key: "nature", label: "Nature" },
  sunset: { key: "nature", label: "Nature" },
  sunrise: { key: "nature", label: "Nature" },
  travel: { key: "travel", label: "Travel" },
  travelstr: { key: "travel", label: "Travel" },
  camping: { key: "nature", label: "Nature" },

  // Health, Fitness, Sports
  runstr: { key: "fitness", label: "Fitness" },
  jogging: { key: "fitness", label: "Fitness" },
  fitness: { key: "fitness", label: "Fitness" },
  workout: { key: "fitness", label: "Fitness" },
  cycling: { key: "fitness", label: "Fitness" },
  marathon: { key: "fitness", label: "Fitness" },
  gym: { key: "fitness", label: "Fitness" },
  jiujitsu: { key: "fitness", label: "Fitness" },
  bjj: { key: "fitness", label: "Fitness" },
  health: { key: "health", label: "Health" },
  carnivore: { key: "health", label: "Health" },
  keto: { key: "health", label: "Health" },
  nutrition: { key: "health", label: "Health" },
  fasting: { key: "health", label: "Health" },
  medical: { key: "health", label: "Health" },
  medicine: { key: "health", label: "Health" },
  sports: { key: "sports", label: "Sports" },
  football: { key: "sports", label: "Sports" },
  soccer: { key: "sports", label: "Sports" },
  baseball: { key: "sports", label: "Sports" },
  basketball: { key: "sports", label: "Sports" },
  hockey: { key: "sports", label: "Sports" },
  tennis: { key: "sports", label: "Sports" },
  golf: { key: "sports", label: "Sports" },

  // Faith, Philosophy, Economics, Liberty, Politics, News, Science
  catholic: { key: "faith", label: "Faith" },
  catholicism: { key: "faith", label: "Faith" },
  christian: { key: "faith", label: "Faith" },
  christianity: { key: "faith", label: "Faith" },
  bible: { key: "faith", label: "Faith" },
  jesus: { key: "faith", label: "Faith" },
  christ: { key: "faith", label: "Faith" },
  church: { key: "faith", label: "Faith" },
  gospel: { key: "faith", label: "Faith" },
  prayer: { key: "faith", label: "Faith" },
  theology: { key: "faith", label: "Faith" },
  philosophy: { key: "philosophy", label: "Philosophy" },
  stoicism: { key: "philosophy", label: "Philosophy" },
  austrian: { key: "economics", label: "Economics" },
  economics: { key: "economics", label: "Economics" },
  economy: { key: "economics", label: "Economics" },
  economia: { key: "economics", label: "Economics" },
  inflation: { key: "economics", label: "Economics" },
  macro: { key: "economics", label: "Economics" },
  gold: { key: "economics", label: "Economics" },
  silver: { key: "economics", label: "Economics" },
  fiat: { key: "economics", label: "Economics" },
  financial: { key: "finance", label: "Finance" },
  finance: { key: "finance", label: "Finance" },
  markets: { key: "markets", label: "Markets" },
  market: { key: "markets", label: "Markets" },
  trading: { key: "markets", label: "Markets" },
  stocks: { key: "markets", label: "Markets" },
  etf: { key: "markets", label: "Markets" },
  libertarian: { key: "liberty", label: "Liberty" },
  libertarianism: { key: "liberty", label: "Liberty" },
  freedom: { key: "liberty", label: "Liberty" },
  sovereignty: { key: "liberty", label: "Liberty" },
  sovereign: { key: "liberty", label: "Liberty" },
  liberdade: { key: "liberty", label: "Liberty" },
  libertad: { key: "liberty", label: "Liberty" },
  freiheit: { key: "liberty", label: "Liberty" },
  politics: { key: "politics", label: "Politics" },
  political: { key: "politics", label: "Politics" },
  politica: { key: "politics", label: "Politics" },
  politik: { key: "politics", label: "Politics" },
  government: { key: "politics", label: "Politics" },
  election: { key: "politics", label: "Politics" },
  elections: { key: "politics", label: "Politics" },
  geopolitics: { key: "politics", label: "Politics" },
  trump: { key: "politics", label: "Politics" },
  congress: { key: "politics", label: "Politics" },
  senate: { key: "politics", label: "Politics" },
  israel: { key: "geopolitics", label: "Geopolitics" },
  iran: { key: "geopolitics", label: "Geopolitics" },
  ukraine: { key: "geopolitics", label: "Geopolitics" },
  russia: { key: "geopolitics", label: "Geopolitics" },
  china: { key: "geopolitics", label: "Geopolitics" },
  war: { key: "geopolitics", label: "Geopolitics" },
  news: { key: "news", label: "News" },
  journalism: { key: "news", label: "News" },
  science: { key: "science", label: "Science" },
  physics: { key: "science", label: "Science" },
  biology: { key: "science", label: "Science" },
  chemistry: { key: "science", label: "Science" },
  astronomy: { key: "space", label: "Space" },
  nasa: { key: "space", label: "Space" },
  spacex: { key: "space", label: "Space" },
  telescope: { key: "space", label: "Space" },
  education: { key: "education", label: "Education" },
  homeschool: { key: "education", label: "Education" },
  parenting: { key: "family", label: "Family" },

  // Japanese & regional high-signal topics
  ビットコイン: { key: "bitcoin", label: "Bitcoin" },
  ライトニング: { key: "lightning", label: "Lightning" },
  イラスト: { key: "art", label: "Art" },
  お絵描き: { key: "art", label: "Art" },
  絵描き: { key: "art", label: "Art" },
  写真: { key: "photography", label: "Photography" },
  カメラ: { key: "photography", label: "Photography" },
  ゲーム: { key: "gaming", label: "Gaming" },
  アニメ: { key: "anime", label: "Anime" },
  マンガ: { key: "anime", label: "Anime" },
  漫画: { key: "anime", label: "Anime" },
  音楽: { key: "music", label: "Music" },
  開発: { key: "dev", label: "Dev" },
  ニュース: { key: "news", label: "News" },
  天気: { key: "weather", label: "Weather" },
  料理: { key: "food", label: "Food" },
  ご飯: { key: "food", label: "Food" },
  ラーメン: { key: "food", label: "Food" },
  コーヒー: { key: "coffee", label: "Coffee" },
  珈琲: { key: "coffee", label: "Coffee" },
  猫: { key: "cats", label: "Cats" },
  ねこ: { key: "cats", label: "Cats" },
  犬: { key: "dogs", label: "Dogs" },
};

export function stripPostNoise(raw: string): string {
  const bounded = raw.length > 1_600 ? raw.slice(0, 1_600) : raw;
  return bounded
    .replace(URL_RE, " ")
    .replace(NOSTR_BECH32_RE, " ")
    .replace(CASHU_OR_HEX_RE, " ")
    .replace(EMAIL_RE, " ");
}

/**
 * Fast, zero-dependency language detector for a single Nostr post (or author corpus).
 * Uses Unicode script detection for non-Latin scripts and function-word + diacritic scoring for Latin scripts.
 */
export function detectPostLanguage(rawText: string): DetectedLangCode | null {
  const cleaned = stripPostNoise(rawText).replace(INLINE_HASHTAG_RE, " ");
  if (!cleaned.trim()) return null;

  let kana = 0;
  let hangul = 0;
  let han = 0;
  let cyrillic = 0;
  let arabic = 0;
  let thai = 0;
  let hebrew = 0;
  let devanagari = 0;
  let greek = 0;
  let latin = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0xff66 && code <= 0xff9f)) kana++;
    else if ((code >= 0xac00 && code <= 0xd7af) || (code >= 0x1100 && code <= 0x11ff)) hangul++;
    else if (code >= 0x4e00 && code <= 0x9fff) han++;
    else if (code >= 0x0400 && code <= 0x04ff) cyrillic++;
    else if (code >= 0x0600 && code <= 0x06ff) arabic++;
    else if (code >= 0x0e00 && code <= 0x0e7f) thai++;
    else if (code >= 0x0590 && code <= 0x05ff) hebrew++;
    else if (code >= 0x0900 && code <= 0x097f) devanagari++;
    else if (code >= 0x0370 && code <= 0x03ff) greek++;
    else if (
      (code >= 0x0041 && code <= 0x005a) ||
      (code >= 0x0061 && code <= 0x007a) ||
      (code >= 0x00c0 && code <= 0x024f)
    ) {
      latin++;
    }
  }

  // Japanese kana and Korean hangul are uniquely diagnostic even inside mixed-script posts (e.g. "GM! おはよう")
  if (kana >= 2 && kana + han >= latin * 0.22) return "ja";
  if (hangul >= 2 && hangul >= latin * 0.22) return "ko";
  if (han >= 3 && kana === 0 && han >= latin * 0.30) return "zh";

  const nonLatinMax = Math.max(cyrillic, arabic, thai, hebrew, devanagari, greek);
  if (nonLatinMax >= 4 && nonLatinMax >= latin * 0.35) {
    if (cyrillic === nonLatinMax) return "ru";
    if (arabic === nonLatinMax) return "ar";
    if (thai === nonLatinMax) return "th";
    if (hebrew === nonLatinMax) return "he";
    if (devanagari === nonLatinMax) return "hi";
    if (greek === nonLatinMax) return "el";
  }

  const lowerCleaned = cleaned.toLowerCase();
  const words = lowerCleaned.match(LATIN_WORD_RE);
  if (!words || words.length < 3) return null;

  let bestLang: DetectedLangCode | null = null;
  let bestScore = 0;
  let secondScore = 0;

  for (let p = 0; p < LATIN_LANG_ENTRIES.length; p++) {
    const [lang, profile] = LATIN_LANG_ENTRIES[p];
    let score = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (profile.strong.has(w)) score += 2.2;
      else if (profile.common.has(w)) score += 1.0;
    }
    if (profile.diacriticRe && score > 0) {
      const matches = lowerCleaned.match(profile.diacriticRe);
      if (matches) score += Math.min(3.2, matches.length * 0.65);
    }
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestLang = lang;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  const minScore = words.length === 3 ? 3.0 : 2.2;
  if (bestLang && bestScore >= minScore && (secondScore === 0 || bestScore >= secondScore * 1.28)) {
    return bestLang;
  }
  return null;
}

function formatTopicLabel(key: string, original?: string): string {
  const mapped = TOPIC_CANONICAL[key];
  if (mapped) return mapped.label;
  const src = original || key;
  if (/[^\u0000-\u024F]/.test(src)) return src;
  if (src.length <= 3 && /^[a-z0-9]+$/i.test(src)) return src.toUpperCase();
  return src.charAt(0).toUpperCase() + src.slice(1);
}

function normalizeTerm(
  raw: string,
  isHashtag: boolean
): { key: string; label: string; isCanonical: boolean } | null {
  let lower = raw.trim().toLowerCase().replace(/^['’_-]+|['’_-]+$/g, "");
  if (!lower) return null;
  if (/^\d+$/.test(lower)) return null;

  // Handle contractions and possessives cleanly (never emit "can't", "that'", etc.)
  if (lower.includes("'") || lower.includes("’")) {
    const collapsed = lower.replace(/['’]/g, "");
    if (STOPWORDS.has(collapsed)) return null;
    if (/['’]s$/.test(lower)) {
      lower = lower.replace(/['’]s$/, "");
    } else {
      // Contraction like "can't", "don't", "c'est", "qu'il" -> never a topic label
      return null;
    }
    if (!lower || lower.includes("'") || lower.includes("’")) return null;
  }

  const isNonLatin = /[^\u0000-\u024F]/.test(lower);
  if (!isNonLatin && !isHashtag && lower.length < 4) return null;
  if (!isNonLatin && isHashtag && lower.length < 2) return null;
  if (isNonLatin && lower.length < 2) return null;
  if (STOPWORDS.has(lower)) return null;

  const mapped = TOPIC_CANONICAL[lower];
  if (mapped) return { ...mapped, isCanonical: true };

  // Strip simple English trailing plural 's' if base is >= 4 chars
  if (
    !isNonLatin &&
    lower.length >= 5 &&
    lower.endsWith("s") &&
    !lower.endsWith("ss") &&
    !lower.endsWith("us") &&
    !lower.endsWith("is")
  ) {
    const singular = lower.slice(0, -1);
    if (STOPWORDS.has(singular)) return null;
    const mappedSing = TOPIC_CANONICAL[singular];
    if (mappedSing) return { ...mappedSing, isCanonical: true };
    return { key: singular, label: formatTopicLabel(singular), isCanonical: false };
  }

  return { key: lower, label: formatTopicLabel(lower), isCanonical: false };
}

function extractPostTerms(
  post: SampledAuthorPost
): Array<{ key: string; label: string; isHashtag: boolean; isCanonical: boolean }> {
  const out = new Map<
    string,
    { key: string; label: string; isHashtag: boolean; isCanonical: boolean }
  >();

  // 1. Explicit NIP-01 `t` tags and NIP-23 `title` / `summary` tags
  let extraTitleText = "";
  for (let i = 0; i < post.tags.length; i++) {
    const t = post.tags[i];
    if (!t || t.length < 2) continue;
    if (t[0] === "t") {
      const norm = normalizeTerm(t[1], true);
      if (norm) out.set(norm.key, { ...norm, isHashtag: true });
    } else if (t[0] === "title" || t[0] === "summary") {
      extraTitleText += ` ${t[1]}`;
    }
  }

  const combined = extraTitleText ? `${extraTitleText} ${post.content}` : post.content;
  const cleaned = stripPostNoise(combined);

  // 2. Inline #hashtags
  INLINE_HASHTAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_HASHTAG_RE.exec(cleaned)) !== null) {
    const norm = normalizeTerm(m[1], true);
    if (norm) out.set(norm.key, { ...norm, isHashtag: true });
  }

  // 3. Body words (Latin + CJK katakana/kanji compounds)
  const bodyOnly = cleaned.replace(INLINE_HASHTAG_RE, " ");
  const latinWords = bodyOnly.match(LATIN_WORD_RE);
  if (latinWords) {
    for (let i = 0; i < latinWords.length; i++) {
      const norm = normalizeTerm(latinWords[i], false);
      if (norm && !out.has(norm.key)) {
        out.set(norm.key, { ...norm, isHashtag: false });
      }
    }
  }
  const cjkTokens = bodyOnly.match(CJK_TOKEN_RE);
  if (cjkTokens) {
    for (let i = 0; i < cjkTokens.length; i++) {
      const norm = normalizeTerm(cjkTokens[i], false);
      if (norm && !out.has(norm.key)) {
        out.set(norm.key, { ...norm, isHashtag: false });
      }
    }
  }

  return Array.from(out.values());
}

interface ExtractedAuthorTerm {
  key: string;
  label: string;
  isCanonical: boolean;
  isHashtag: boolean;
  posts: number;
}

interface ExtractedAuthorFeatures {
  len: number;
  firstId: string;
  lastId: string;
  sampledPosts: number;
  langWeights: Map<DetectedLangCode, number> | null;
  terms: ExtractedAuthorTerm[];
}

// WeakMap keyed by immutable author post arrays so progressive multi-batch recomputations
// extract regexes and language features ONCE per author instead of re-parsing thousands of posts.
const authorFeaturesCache = new WeakMap<readonly SampledAuthorPost[], ExtractedAuthorFeatures>();

function extractAuthorFeatures(posts: readonly SampledAuthorPost[]): ExtractedAuthorFeatures {
  const len = Math.min(posts.length, 12);
  const firstId = len > 0 ? `${posts[0].id}:${posts[0].content.length}` : "";
  const lastId = len > 0 ? `${posts[len - 1].id}:${posts[len - 1].content.length}` : "";
  const cached = authorFeaturesCache.get(posts);
  if (cached && cached.len === len && cached.firstId === firstId && cached.lastId === lastId) {
    return cached;
  }

  const termMap = new Map<string, ExtractedAuthorTerm>();
  const postLangCounts = new Map<DetectedLangCode, number>();
  let detectedCount = 0;
  const combinedAuthorText: string[] = [];

  for (let p = 0; p < len; p++) {
    const post = posts[p];
    if (post.content) combinedAuthorText.push(post.content);

    const lang = detectPostLanguage(post.content);
    if (lang) {
      postLangCounts.set(lang, (postLangCounts.get(lang) ?? 0) + 1);
      detectedCount++;
    }

    const extracted = extractPostTerms(post);
    for (let t = 0; t < extracted.length; t++) {
      const item = extracted[t];
      let acc = termMap.get(item.key);
      if (!acc) {
        acc = {
          key: item.key,
          label: item.label,
          isCanonical: item.isCanonical,
          isHashtag: item.isHashtag,
          posts: 0,
        };
        termMap.set(item.key, acc);
      } else {
        if (item.isHashtag) acc.isHashtag = true;
        if (item.isCanonical) acc.isCanonical = true;
      }
      acc.posts++;
    }
  }

  let langWeights: Map<DetectedLangCode, number> | null = null;
  if (detectedCount > 0) {
    langWeights = new Map<DetectedLangCode, number>();
    for (const [lang, cnt] of postLangCounts) {
      langWeights.set(lang, cnt / detectedCount);
    }
  } else if (combinedAuthorText.length > 0) {
    const corpusLang = detectPostLanguage(combinedAuthorText.join(" "));
    if (corpusLang) {
      langWeights = new Map([[corpusLang, 1.0]]);
    }
  }

  const features: ExtractedAuthorFeatures = {
    len,
    firstId,
    lastId,
    sampledPosts: len,
    langWeights,
    terms: Array.from(termMap.values()),
  };
  authorFeaturesCache.set(posts, features);
  return features;
}

/**
 * Pure, deterministic TF-IDF + language auto-labeler over sampled posts grouped by cluster.
 */
export function computeClusterTopicLabels(
  clusters: readonly ClusterSampleRequest[],
  postsByAuthor: ReadonlyMap<string, readonly SampledAuthorPost[]>
): Map<number, ClusterTopicLabel> {
  interface TermAcc {
    label: string;
    isCanonical: boolean;
    authors: Set<string>;
    hashtagAuthors: Set<string>;
    posts: number;
  }

  interface ClusterWork {
    clusterId: number;
    terms: Map<string, TermAcc>;
    authorLangWeights: Map<string, Map<DetectedLangCode, number>>;
    sampledAuthors: Set<string>;
    sampledPosts: number;
  }

  const works: ClusterWork[] = [];
  const clusterDf = new Map<string, number>();
  const clusterShareSum = new Map<string, number>();

  for (let i = 0; i < clusters.length; i++) {
    const req = clusters[i];
    const terms = new Map<string, TermAcc>();
    const authorLangWeights = new Map<string, Map<DetectedLangCode, number>>();
    const sampledAuthors = new Set<string>();
    let sampledPosts = 0;

    for (let a = 0; a < req.authors.length; a++) {
      const pk = req.authors[a].toLowerCase();
      const posts = postsByAuthor.get(pk);
      if (!posts || posts.length === 0) continue;
      sampledAuthors.add(pk);
      const feat = extractAuthorFeatures(posts);
      sampledPosts += feat.sampledPosts;

      if (feat.langWeights) {
        authorLangWeights.set(pk, feat.langWeights);
      }

      const authorTerms = feat.terms;
      for (let t = 0; t < authorTerms.length; t++) {
        const item = authorTerms[t];
        let acc = terms.get(item.key);
        if (!acc) {
          acc = {
            label: item.label,
            isCanonical: item.isCanonical,
            authors: new Set<string>(),
            hashtagAuthors: new Set<string>(),
            posts: 0,
          };
          terms.set(item.key, acc);
        }
        acc.authors.add(pk);
        if (item.isHashtag) acc.hashtagAuthors.add(pk);
        if (item.isCanonical) acc.isCanonical = true;
        acc.posts += item.posts;
      }
    }

    // Track cluster document frequency and cross-cluster mean share for terms present across >= 2 distinct authors
    const clusterSampledCount = sampledAuthors.size;
    for (const [key, acc] of terms) {
      if (acc.authors.size >= 2) {
        clusterDf.set(key, (clusterDf.get(key) ?? 0) + 1);
      }
      if (clusterSampledCount >= 2) {
        clusterShareSum.set(
          key,
          (clusterShareSum.get(key) ?? 0) + acc.authors.size / clusterSampledCount
        );
      }
    }

    works.push({
      clusterId: req.clusterId,
      terms,
      authorLangWeights,
      sampledAuthors,
      sampledPosts,
    });
  }

  const activeClusterCount = Math.max(
    1,
    works.filter((w) => w.sampledAuthors.size >= 2).length
  );
  const results = new Map<number, ClusterTopicLabel>();

  for (let i = 0; i < works.length; i++) {
    const w = works[i];
    if (w.sampledPosts === 0) continue;

    // 1. Cluster language detection (fractional author voting so bilingual clusters are recognized,
    //    with honest consensus thresholds so English clusters don't get false foreign-language tags)
    const langVotes = new Map<DetectedLangCode, number>();
    const langAuthorPresence = new Map<DetectedLangCode, number>();
    const totalLangAuthors = w.authorLangWeights.size;
    for (const weights of w.authorLangWeights.values()) {
      for (const [l, weight] of weights) {
        langVotes.set(l, (langVotes.get(l) ?? 0) + weight);
        if (weight >= 0.2) {
          langAuthorPresence.set(l, (langAuthorPresence.get(l) ?? 0) + 1);
        }
      }
    }

    const languageBreakdown: ClusterLanguageStat[] = [];
    if (totalLangAuthors > 0) {
      for (const [code, votes] of langVotes) {
        const share = votes / totalLangAuthors;
        const authors = langAuthorPresence.get(code) ?? 0;
        if (authors >= 2 && share >= 0.14) {
          languageBreakdown.push({
            code,
            name: LANG_DISPLAY_NAME[code],
            share,
            authors,
          });
        }
      }
      languageBreakdown.sort((a, b) => b.share - a.share || b.authors - a.authors);
    }

    let dominantLang: DetectedLangCode | null = null;
    let dominantLangShare = 0;
    if (totalLangAuthors >= 2) {
      let bestNonEn: DetectedLangCode | null = null;
      let bestNonEnVotes = 0;
      let bestNonEnAuthors = 0;
      for (const [l, votes] of langVotes) {
        if (l === "en") continue;
        if (votes > bestNonEnVotes) {
          bestNonEnVotes = votes;
          bestNonEn = l;
          bestNonEnAuthors = langAuthorPresence.get(l) ?? 0;
        }
      }
      const nonEnShare = bestNonEnVotes / totalLangAuthors;
      const minNonEnAuthors = totalLangAuthors >= 8 ? 3 : 2;
      const minNonEnShare = totalLangAuthors >= 8 ? 0.32 : 0.42;
      if (bestNonEn && bestNonEnAuthors >= minNonEnAuthors && nonEnShare >= minNonEnShare) {
        dominantLang = bestNonEn;
        dominantLangShare = nonEnShare;
      } else {
        const enShare = (langVotes.get("en") ?? 0) / totalLangAuthors;
        if (enShare >= 0.5) {
          dominantLang = "en";
          dominantLangShare = enShare;
        }
      }
    }

    // 2. Three-tier precision TF-IDF ranking across clusters:
    //    `topTerms` keeps up to 8 terms (>= 2 authors) for hover/click detail cards,
    //    while the map headline `label` suppresses network-wide ambient topics (like ubiquitous
    //    Bitcoin on Nostr) unless a cluster has no stronger distinctive specialty.
    type ScoredTerm = ClusterTopicTerm & {
      hashtagAuthors: number;
      isAmbient: boolean;
      lift: number;
      localShare: number;
    };
    const scored: ScoredTerm[] = [];
    const sampledCount = w.sampledAuthors.size;
    const minDetailCanonicalAuthors = sampledCount >= 3 ? 2 : 1;
    const minUnlistedAuthors = Math.max(5, Math.ceil(sampledCount * 0.48));
    const maxUnlistedDf = Math.max(2, Math.floor(activeClusterCount * 0.2));

    for (const [key, acc] of w.terms) {
      const authorCount = acc.authors.size;
      const hashtagAuthorCount = acc.hashtagAuthors.size;
      const df = clusterDf.get(key) ?? 1;
      const dfRatio = df / activeClusterCount;
      const globalMeanShare = (clusterShareSum.get(key) ?? 0) / activeClusterCount;
      const localShare = authorCount / Math.max(1, sampledCount);
      const lift = globalMeanShare > 0 ? localShare / Math.max(0.05, globalMeanShare) : 1;
      const isAmbient = activeClusterCount >= 5 && dfRatio >= 0.5;

      let tierMultiplier = 0;
      if (acc.isCanonical) {
        if (authorCount < minDetailCanonicalAuthors) continue;
        if (authorCount === 1 && hashtagAuthorCount === 0) continue;
        tierMultiplier = hashtagAuthorCount > 0 ? 2.5 : 2.05;
      } else if (hashtagAuthorCount >= 2 || (sampledCount <= 2 && hashtagAuthorCount >= 1)) {
        if (key.length < 3) continue;
        tierMultiplier = 1.75;
      } else {
        if (authorCount < minUnlistedAuthors || df > maxUnlistedDf || key.length < 5) {
          continue;
        }
        tierMultiplier = 0.65;
      }

      // Steeper IDF with ambient-background damping lets distinctive cluster specialties
      // outrank network-wide baseline topics (such as ambient Bitcoin across Nostr clusters).
      let idf = 0.22 + 0.85 * Math.log((activeClusterCount + 1) / (df + 0.7));
      if (isAmbient) {
        const liftFactor = Math.min(1.0, Math.max(0.24, (lift - 0.65) * 0.5));
        idf *= liftFactor;
      }
      const authorShareBonus = 1 + Math.min(0.65, authorCount / Math.max(4, sampledCount));
      const tf = authorCount + 0.14 * Math.log1p(acc.posts);
      const score = tf * idf * tierMultiplier * authorShareBonus;

      scored.push({
        term: key,
        label: acc.isCanonical ? acc.label : hashtagAuthorCount > 0 ? `#${key}` : acc.label,
        searchTag: key.replace(/[^a-z0-9\p{L}]/giu, "").toLowerCase() || key,
        score,
        authors: authorCount,
        posts: acc.posts,
        fromHashtag: hashtagAuthorCount > 0,
        isCanonical: acc.isCanonical,
        hashtagAuthors: hashtagAuthorCount,
        isAmbient,
        lift,
        localShare,
      });
    }

    scored.sort((a, b) => b.score - a.score || b.authors - a.authors || a.term.localeCompare(b.term));

    const topTerms: ClusterTopicTerm[] = [];
    const topTermsWithMeta: ScoredTerm[] = [];
    const seenLabels = new Set<string>();
    const seenSearchTags = new Set<string>();
    const langDisplay = dominantLang && dominantLang !== "en" ? LANG_DISPLAY_NAME[dominantLang] : null;
    if (langDisplay) seenLabels.add(langDisplay.toLowerCase());

    for (let k = 0; k < scored.length && topTerms.length < 8; k++) {
      const item = scored[k];
      const lblKey = item.label.replace(/^#/, "").toLowerCase();
      const searchKey = item.searchTag.toLowerCase();
      if (seenLabels.has(lblKey) || seenSearchTags.has(searchKey)) continue;
      seenLabels.add(lblKey);
      seenSearchTags.add(searchKey);
      const {
        hashtagAuthors: _ha,
        isAmbient: _ia,
        lift: _lf,
        localShare: _ls,
        ...cleanTerm
      } = item;
      topTerms.push(cleanTerm);
      topTermsWithMeta.push(item);
    }

    // Honest headline consensus gate for map badges:
    // Require >= 3 distinct authors on 12+ sampled clusters (and >= 2 on 4..11 sampled clusters)
    // so genuine distinctive specialties surface while 2-author flukes on large samples stay in topTerms.
    const headlineMinAuthors = sampledCount >= 12 ? 3 : sampledCount >= 4 ? 2 : 1;
    const headlineMinHashtagAuthors = sampledCount >= 12 ? 3 : sampledCount >= 2 ? 2 : 1;

    const qualifiesForHeadline = (item: ScoredTerm): boolean => {
      if (item.hashtagAuthors >= headlineMinHashtagAuthors) return true;
      if (item.isCanonical && item.authors >= headlineMinAuthors && item.posts >= headlineMinAuthors) {
        return true;
      }
      if (!item.isCanonical && item.authors >= minUnlistedAuthors) return true;
      return false;
    };

    const overlapsExistingPart = (candidateLabel: string, existingParts: readonly string[]): boolean => {
      const cand = candidateLabel.replace(/^#/, "").toLowerCase();
      if (cand.length < 4) return false;
      for (let p = 0; p < existingParts.length; p++) {
        const prev = existingParts[p].replace(/^#/, "").toLowerCase();
        if (prev.length < 4) continue;
        if (cand === prev || cand.includes(prev) || prev.includes(cand)) return true;
      }
      return false;
    };

    const headlineCandidates = topTermsWithMeta.filter(qualifiesForHeadline);
    const nonAmbientHeadline = headlineCandidates.filter((item) => !item.isAmbient);
    const parts: string[] = [];
    const topics: string[] = [];
    const chosenTerms = new Set<string>();
    if (langDisplay) {
      parts.push(langDisplay);
      // Pair a non-English language only with a distinctive non-ambient topic (never ambient filler).
      const langPool = nonAmbientHeadline.length > 0 ? nonAmbientHeadline : headlineCandidates;
      for (let k = 0; k < langPool.length && topics.length < 1; k++) {
        const candidate = langPool[k];
        if (candidate.isAmbient) continue;
        if (overlapsExistingPart(candidate.label, parts)) continue;
        if (candidate.score < 4.0 && candidate.hashtagAuthors < headlineMinHashtagAuthors) continue;
        topics.push(candidate.label);
        parts.push(candidate.label);
        chosenTerms.add(candidate.term);
      }
    } else {
      // Prefer distinctive non-ambient specialties over network-wide background topics.
      const primaryPool = nonAmbientHeadline.length > 0 ? nonAmbientHeadline : headlineCandidates;
      for (let k = 0; k < primaryPool.length && topics.length < 2; k++) {
        const candidate = primaryPool[k];
        if (overlapsExistingPart(candidate.label, parts)) continue;
        if (topics.length === 1) {
          if (candidate.isAmbient) continue;
          if (candidate.score < primaryPool[0].score * 0.52) break;
        }
        topics.push(candidate.label);
        parts.push(candidate.label);
        chosenTerms.add(candidate.term);
      }

      // Prominent explicit `#hashtag` fallback when no distinctive topic met consensus
      // (or when only an ambient baseline topic qualified).
      const onlyAmbient =
        topics.length === 1 &&
        chosenTerms.size === 1 &&
        headlineCandidates.some((c) => chosenTerms.has(c.term) && c.isAmbient);
      const onlyGenericBitcoin =
        topics.length === 1 && chosenTerms.size === 1 && chosenTerms.has("bitcoin");
      if (topics.length === 0 || onlyAmbient || onlyGenericBitcoin) {
        const minFallbackHashtagAuthors = sampledCount >= 2 ? 2 : 1;
        const hashtagFallbacks = topTermsWithMeta.filter(
          (item) =>
            !chosenTerms.has(item.term) &&
            !item.isAmbient &&
            item.hashtagAuthors >= minFallbackHashtagAuthors &&
            !overlapsExistingPart(item.label, parts)
        );
        const maxFallback = topics.length === 0 ? 2 : 1;
        for (let k = 0; k < hashtagFallbacks.length && k < maxFallback; k++) {
          const fb = hashtagFallbacks[k];
          if (k === 1 && fb.score < hashtagFallbacks[0].score * 0.6) break;
          const display = fb.label.startsWith("#") ? fb.label : `#${fb.label}`;
          if (onlyAmbient && topics.length === 1) {
            // Replace bare ambient fallback with the cluster's distinctive `#hashtag`
            topics[0] = display;
            parts[0] = display;
          } else {
            topics.push(display);
            parts.push(display);
          }
          chosenTerms.add(fb.term);
        }
      }
    }

    const label = parts.join(" · ");
    if (!label && topTerms.length === 0) continue;

    results.set(w.clusterId, {
      clusterId: w.clusterId,
      label,
      language: dominantLang,
      languageShare: dominantLangShare,
      languageBreakdown,
      topics,
      topTerms,
      coreAuthors: Array.from(w.sampledAuthors),
      sampledAuthors: w.sampledAuthors.size,
      sampledPosts: w.sampledPosts,
    });
  }

  return results;
}

const TOPIC_SEARCH_ALIASES: Record<string, readonly string[]> = {
  bitcoin: ["bitcoin", "btc"],
  "self-custody": ["selfcustody", "coldcard", "multisig", "utxo"],
  selfcustody: ["selfcustody", "coldcard", "multisig", "utxo"],
  lightning: ["lightning", "lightningnetwork"],
  ecash: ["ecash", "cashu", "fedimint"],
  mining: ["mining", "bitaxe"],
  monero: ["monero", "xmr"],
  photography: ["photography", "photostr"],
  art: ["art", "artstr"],
  music: ["music", "musicstr", "tunestr"],
  gardening: ["gardening", "grownostr", "homesteading"],
  food: ["food", "foodstr"],
  coffee: ["coffee", "coffeestr", "coffeechain"],
  books: ["books", "bookstr"],
  dev: ["dev", "devstr", "nostrdev"],
  rust: ["rust", "rustlang"],
  linux: ["linux", "nixos"],
  "self-hosting": ["selfhosted", "homelab"],
  selfhosting: ["selfhosted", "homelab"],
  "mesh-radio": ["meshtastic", "hamradio"],
  meshradio: ["meshtastic", "hamradio"],
  podcasts: ["podcast", "podcasts", "podcasting"],
  gaming: ["gaming", "gamestr"],
  fitness: ["fitness", "runstr", "running"],
  memes: ["memes", "meme", "memestr"],
  cats: ["cats", "catstr"],
  dogs: ["dogs", "dogstr"],
  travel: ["travel", "travelstr"],
  faith: ["catholic", "christian", "bible"],
  economics: ["economics", "austrian"],
  liberty: ["liberty", "freedom", "libertarian"],
  ai: ["ai", "llm"],
  thailand: ["siamstr", "thailand"],
};

export function expandTopicSearchTags(rawTag: string): string[] {
  const clean = rawTag.trim().replace(/^#+/, "").toLowerCase();
  if (!clean) return [];
  const aliased = TOPIC_SEARCH_ALIASES[clean];
  if (aliased) return [...aliased];
  return [clean];
}

// Session-scoped bounded cache of sampled posts per author so toggling Topics, switching
// layouts/cluster caps, or zooming into new sub-clusters in infinite mode never refetches redundantly.
const MAX_CACHED_AUTHORS = 4_000;
const sessionAuthorPostsCache = new Map<string, SampledAuthorPost[]>();

function rememberAuthorPosts(pk: string, posts: SampledAuthorPost[]): void {
  if (!sessionAuthorPostsCache.has(pk) && sessionAuthorPostsCache.size >= MAX_CACHED_AUTHORS) {
    const oldest = sessionAuthorPostsCache.keys().next().value;
    if (oldest !== undefined) sessionAuthorPostsCache.delete(oldest);
  }
  sessionAuthorPostsCache.set(pk, posts);
}

export function clearClusterTopicPostCache(): void {
  sessionAuthorPostsCache.clear();
}

export function getCachedAuthorPostsSnapshot(): ReadonlyMap<string, readonly SampledAuthorPost[]> {
  return sessionAuthorPostsCache;
}

export interface ClusterTopicLabelSession {
  addClusters: (extraClusters: readonly ClusterSampleRequest[]) => void;
  cancel: () => void;
}

/**
 * Incremental, throttled cluster topic labeling session.
 * Newly discovered viewport clusters (e.g., in `Clusters: ∞` mode) are appended to the active
 * fetch queue without cancelling in-flight relay requests or recomputing features synchronously
 * inside animation frames.
 */
export function createClusterTopicLabelSession(options: {
  onUpdate: (labels: Map<number, ClusterTopicLabel>, progress: { done: number; total: number }) => void;
  onClustersSettled?: (clusterIds: number[], labels: Map<number, ClusterTopicLabel>) => void;
  onDone?: (labels: Map<number, ClusterTopicLabel>) => void;
  relays?: readonly string[];
  timeoutMs?: number;
  updateIntervalMs?: number;
}): ClusterTopicLabelSession {
  let cancelled = false;
  const activeCancels: Array<() => void> = [];
  const clustersById = new Map<number, ClusterSampleRequest>();
  const postsByAuthor = new Map<string, SampledAuthorPost[]>();
  const queuedOrFetchedAuthors = new Set<string>();
  const authorToPendingClusters = new Map<string, Set<number>>();
  const pendingCountByCluster = new Map<number, number>();
  const settledClusterIds = new Set<number>();
  const pendingBatches: string[][] = [];

  const BATCH_SIZE = 8;
  const MAX_CONCURRENT = 6;
  const updateIntervalMs = Math.max(0, options.updateIntervalMs ?? 380);

  let totalBatches = 0;
  let completedBatches = 0;
  let lastEmitMs = 0;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDirty = false;
  let pendingSettledBuffer: number[] = [];

  const flushEmit = (forceFinal = false) => {
    if (cancelled) return;
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    const allClusters = Array.from(clustersById.values());
    if (allClusters.length === 0) return;

    const settledNow = pendingSettledBuffer.length > 0 ? pendingSettledBuffer.splice(0) : [];
    const shouldCompute = pendingDirty || settledNow.length > 0 || forceFinal;
    if (!shouldCompute) return;

    pendingDirty = false;
    lastEmitMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const labels = computeClusterTopicLabels(allClusters, postsByAuthor);
    options.onUpdate(labels, {
      done: Math.max(completedBatches, totalBatches === 0 ? 1 : 0),
      total: Math.max(1, totalBatches),
    });
    if (settledNow.length > 0) {
      options.onClustersSettled?.(settledNow, labels);
    }
    if (forceFinal) {
      options.onDone?.(labels);
    }
  };

  const scheduleEmit = (forceImmediate = false) => {
    if (cancelled) return;
    pendingDirty = true;
    const isIdle = pendingBatches.length === 0 && activeCancels.length === 0;
    if (isIdle && (forceImmediate || updateIntervalMs === 0)) {
      flushEmit(true);
      return;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = now - lastEmitMs;
    const delay =
      forceImmediate || (lastEmitMs === 0 && isIdle)
        ? 0
        : isIdle
          ? Math.min(40, Math.max(0, updateIntervalMs - elapsed))
          : elapsed >= updateIntervalMs
            ? 0
            : updateIntervalMs - elapsed;
    if (emitTimer !== null) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      const idleNow = pendingBatches.length === 0 && activeCancels.length === 0;
      flushEmit(idleNow);
    }, delay);
  };

  const resolvePendingAuthor = (pk: string) => {
    const cids = authorToPendingClusters.get(pk);
    if (!cids) return;
    authorToPendingClusters.delete(pk);
    for (const cid of cids) {
      const rem = (pendingCountByCluster.get(cid) ?? 1) - 1;
      if (rem <= 0) {
        pendingCountByCluster.delete(cid);
        if (!settledClusterIds.has(cid)) {
          settledClusterIds.add(cid);
          pendingSettledBuffer.push(cid);
        }
      } else {
        pendingCountByCluster.set(cid, rem);
      }
    }
  };

  const runNext = () => {
    while (!cancelled && pendingBatches.length > 0 && activeCancels.length < MAX_CONCURRENT) {
      const batch = pendingBatches.shift()!;
      const req = fetchAuthorSamplePosts(batch, {
        maxPerAuthor: 8,
        relays: options.relays,
        timeoutMs: options.timeoutMs ?? 2_400,
      });
      activeCancels.push(req.cancel);

      void req.promise.then((posts) => {
        const idx = activeCancels.indexOf(req.cancel);
        if (idx >= 0) activeCancels.splice(idx, 1);
        if (cancelled) return;

        const grouped = new Map<string, SampledAuthorPost[]>();
        for (let b = 0; b < batch.length; b++) grouped.set(batch[b], []);
        for (let p = 0; p < posts.length; p++) {
          const post = posts[p];
          const list = grouped.get(post.pubkey);
          if (list) list.push(post);
        }
        for (const [pk, list] of grouped) {
          if (posts.length > 0 || list.length > 0) {
            rememberAuthorPosts(pk, list);
          }
          postsByAuthor.set(pk, list);
          resolvePendingAuthor(pk);
        }

        completedBatches++;
        if (pendingBatches.length > 0) {
          runNext();
        }
        const isIdle = pendingBatches.length === 0 && activeCancels.length === 0;
        scheduleEmit(isIdle);
      });
    }
  };

  const addClusters = (extraClusters: readonly ClusterSampleRequest[]) => {
    if (cancelled || extraClusters.length === 0) return;
    const newlyMissingAuthors: string[] = [];
    let addedAnyCluster = false;
    let hasCachedHits = false;

    for (let i = 0; i < extraClusters.length; i++) {
      const rawReq = extraClusters[i];
      if (clustersById.has(rawReq.clusterId)) continue;
      addedAnyCluster = true;
      clustersById.set(rawReq.clusterId, rawReq);

      let missingForCluster = 0;
      const seenClusterAuthors = new Set<string>();
      for (let a = 0; a < rawReq.authors.length; a++) {
        const pk = rawReq.authors[a].toLowerCase();
        if (seenClusterAuthors.has(pk)) continue;
        seenClusterAuthors.add(pk);

        const cached = sessionAuthorPostsCache.get(pk);
        if (cached !== undefined) {
          postsByAuthor.set(pk, cached);
          hasCachedHits = true;
          continue;
        }
        if (postsByAuthor.has(pk)) {
          hasCachedHits = true;
          continue;
        }

        missingForCluster++;
        let waiting = authorToPendingClusters.get(pk);
        if (!waiting) {
          waiting = new Set<number>();
          authorToPendingClusters.set(pk, waiting);
        }
        waiting.add(rawReq.clusterId);

        if (!queuedOrFetchedAuthors.has(pk)) {
          queuedOrFetchedAuthors.add(pk);
          newlyMissingAuthors.push(pk);
        }
      }

      if (missingForCluster > 0) {
        pendingCountByCluster.set(rawReq.clusterId, missingForCluster);
      } else if (!settledClusterIds.has(rawReq.clusterId)) {
        settledClusterIds.add(rawReq.clusterId);
        pendingSettledBuffer.push(rawReq.clusterId);
      }
    }

    if (!addedAnyCluster) return;

    // Keep batches <= 8 authors so `fetchAuthorSamplePosts` sends independent per-author filters
    // in a single NIP-01 REQ (stays safely under max_filters=10 while eliminating author starvation).
    for (let i = 0; i < newlyMissingAuthors.length; i += BATCH_SIZE) {
      pendingBatches.push(newlyMissingAuthors.slice(i, i + BATCH_SIZE));
      totalBatches++;
    }

    if (pendingBatches.length > 0) {
      runNext();
    }

    const isIdle = pendingBatches.length === 0 && activeCancels.length === 0;
    if (isIdle || hasCachedHits || pendingSettledBuffer.length > 0) {
      scheduleEmit(false);
    }
  };

  const cancel = () => {
    cancelled = true;
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    pendingBatches.length = 0;
    for (const stop of activeCancels.splice(0)) {
      stop();
    }
  };

  return { addClusters, cancel };
}

/**
 * Sample recent kind-1 / kind-30023 posts from each cluster's top representative authors
 * using zero-starvation per-author multi-filter REQs, then derive language + TF-IDF topic labels progressively.
 */
export function startClusterTopicLabeling(
  clusters: readonly ClusterSampleRequest[],
  options: {
    onUpdate: (labels: Map<number, ClusterTopicLabel>, progress: { done: number; total: number }) => void;
    onDone?: (labels: Map<number, ClusterTopicLabel>) => void;
    relays?: readonly string[];
    timeoutMs?: number;
  }
): () => void {
  const session = createClusterTopicLabelSession(options);
  session.addClusters(clusters);
  return session.cancel;
}
