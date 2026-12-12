// Keyword search in the recognized speech. The list has one word or phrase per line. A word is found by
// any part of it ("дом" finds "домик" and "на доме"), the whole word is then what is highlighted.
// The cost is that a short part also finds unrelated words ("кот" finds "который").
//
// Whisper does not spell a word the same way every time: a nickname or a foreign word comes out in Latin letters
// ("энзай вайлоли" was written "nzai valoli"), letters get lost, a word is split in two. So the text and the
// keywords are compared in one Latin spelling, and a longer keyword is found with a letter or two wrong, and
// whatever the spaces in it are.

// Cyrillic and Latin are mapped to one phonetic Latin spelling so Whisper's alternating scripts and
// English loanwords in Russian speech ("стрим"/"stream", "enzzai"/"энзай", "whylollycry"/"вайлоликрай")
// compare alike.
const LATIN = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l",
  м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh",
  щ: "sh", ъ: "", ы: "i", ь: "", э: "e", ю: "iu", я: "ia", y: "i", j: "zh", w: "v", x: "ks", q: "k",
};
const PHONETIC_RULES = {
  t: [["tion", "shn"], ["tch", "ch"]],
  s: [["sion", "shn"]],
  d: [["dge", "zh"]],
  i: [["igh", "ai"]],
  д: [["дж", "zh"]],
  т: [["тч", "ch"]],
  c: [["ck", "k"], ["ch", "ch"]],
  p: [["ph", "f"]],
  w: [["wh", "v"]],
  q: [["qu", "kv"]],
  e: [["ee", "i"], ["ea", "i"]],
  o: [["oo", "u"], ["ow", "ou"]],
};
const LATIN_WORD = /^[a-z]+$/;
// Monosyllabic Latin magic-e words ("game" -> "geim", "like" -> "laik", "rage" -> "reizh").
const MAGIC_E = /^([^aeiouy]*)([aiy])(?:[bcdfghjklmnpqrstvwxz]e|ge)$/;
const CONSONANT_BEFORE_E = /[aeiouy].*[bcdfghjklmnpqrstvwxz]e$/;
const SIMILAR_CONSONANTS = new Set(["bp", "pb", "vf", "fv", "gk", "kg", "dt", "td", "zs", "sz"]);
const isLetter = (char) => /[\p{L}\p{N}]/u.test(char);

// A keyword may be found with errors: a letter lost, added or changed. Whisper mostly loses or changes vowels
// ("вайлоли" is written "valoli"), so an error with a vowel costs half of one with a consonant, and a short keyword
// (the user is still typing it) may only have one such. Shorter than MIN_LETTERS_FOR_ERRORS must match exactly,
// a longer one may have 1 error, and one more for every LETTERS_PER_ERROR letters over 5.
const MIN_LETTERS_FOR_ERRORS = 4;
const LETTERS_PER_ERROR = 5;
const VOWEL_ERROR = 0.5;
const isVowel = (letter) => "aeiou".includes(letter);
const allowedErrors = (letters) => {
  if (letters < MIN_LETTERS_FOR_ERRORS) return 0;
  return letters < 6 ? VOWEL_ERROR : Math.max(1, Math.floor(letters / LETTERS_PER_ERROR));
};
const lossCost = (letter) => (isVowel(letter) ? VOWEL_ERROR : 1); // a letter lost or added
const changeCost = (from, to, forgiveVoicing) => {
  if (from === to) return 0;
  if (isVowel(from) && isVowel(to)) return VOWEL_ERROR;
  if (forgiveVoicing && SIMILAR_CONSONANTS.has(from + to)) return VOWEL_ERROR;
  return 1;
};

/** Append one word (a contiguous run of letters) in the common phonetic spelling, preserving `origin` indices. */
function spellWord(rawWord, wordStart, out) {
  const word = rawWord.toLowerCase();
  const isLatin = LATIN_WORD.test(word);
  const magic = isLatin && word.length >= 4 ? MAGIC_E.exec(word) : null;
  const magicIndex = magic ? magic[1].length : -1;
  const dropFinalE = isLatin && word.length >= 4 && !word.endsWith("ge") && CONSONANT_BEFORE_E.test(word);
  const collapseDoubles = word.length >= 3 && new Set(word).size > 1;
  let lastChar = "";

  const push = (letters, index) => {
    for (const ch of letters) {
      if (collapseDoubles && ch === lastChar && ch >= "a" && ch <= "z") continue;
      out.key += ch;
      out.origin.push(index);
      lastChar = ch;
    }
  };

  for (let i = 0; i < word.length; ) {
    if (i === magicIndex) {
      push(word[i] === "a" ? "ei" : "ai", wordStart + i);
      i++;
      continue;
    }
    if (dropFinalE && i === word.length - 1) break;
    if (isLatin && i === word.length - 3 && word.length >= 5 && word.endsWith("ate")) {
      // Multi-syllable "-ate" sits between Russian "-ат" ("донат") and "-ейт" ("донейт", "тиммейт").
      push("et", wordStart + i);
      break;
    }
    if (isLatin && i === word.length - 2 && word.endsWith("ge")) {
      push("zh", wordStart + i);
      break;
    }
    if (isLatin && i > 0 && isVowel(word[i - 1]) && word.startsWith("gh", i)) {
      i += 2;
      continue;
    }
    const char = word[i];
    const rule = PHONETIC_RULES[char]?.find(([from]) => word.startsWith(from, i));
    if (rule) {
      push(rule[1], wordStart + i);
      i += rule[0].length;
      continue;
    }
    if (char === "c") {
      push("eiy".includes(word[i + 1] ?? "") ? "s" : "k", wordStart + i);
    } else {
      push(LATIN[char] ?? char, wordStart + i);
    }
    i++;
  }
}

/**
 * `text` in the common spelling: `key` has the letters in Latin and one space for any run of other characters,
 * `origin[i]` is the index in `text` of the character that gave `key[i]`.
 */
function spell(text) {
  const out = { key: "", origin: [] };
  for (let index = 0; index < text.length; ) {
    if (!isLetter(text[index])) {
      if (!out.key.endsWith(" ")) {
        out.key += " ";
        out.origin.push(index);
      }
      index++;
      continue;
    }
    const start = index;
    while (index < text.length && isLetter(text[index])) index++;
    spellWord(text.slice(start, index), start, out);
  }
  return out;
}

/** The list typed by the user as matchers; lines without a letter (an empty one, a lone "*") are skipped. */
export function compileKeywords(text) {
  return text.split("\n")
    .map((line) => spell(line.replaceAll("*", "")).key.trim())
    .filter((key) => /[\p{L}\p{N}]/u.test(key))
    .map((key) => {
      const glued = key.replaceAll(" ", "");
      return { key, glued, maxErrors: allowedErrors(glued.length) };
    });
}

/**
 * The [start, end) places in `text` (a key) where `pattern` is found with at most `maxErrors` letters
 * added, lost or changed. For every end in the text, the fewest errors of a match ending there and where that match
 * starts (the edit distance of Sellers' algorithm); a run of neighbouring ends is one match, the one with the fewest
 * errors.
 */
function approximateMatches(pattern, text, maxErrors) {
  const forgiveVoicing = maxErrors >= 1;
  let errors = Array.from({ length: text.length + 1 }, () => 0); // a match may start anywhere in the text
  let starts = errors.map((_, j) => j);
  for (let i = 1; i <= pattern.length; i++) {
    const rowErrors = [errors[0] + lossCost(pattern[i - 1])];
    const rowStarts = [0];
    for (let j = 1; j <= text.length; j++) {
      const options = [
        [errors[j - 1] + changeCost(pattern[i - 1], text[j - 1], forgiveVoicing), starts[j - 1]],
        [errors[j] + lossCost(pattern[i - 1]), starts[j]], // a letter of the pattern lost in the text
        [rowErrors[j - 1] + lossCost(text[j - 1]), rowStarts[j - 1]], // a letter added in the text
      ];
      const [best, start] = options.reduce((a, b) => (b[0] < a[0] ? b : a));
      rowErrors.push(best);
      rowStarts.push(start);
    }
    errors = rowErrors;
    starts = rowStarts;
  }
  const ranges = [];
  for (let j = 1; j <= text.length; j++) {
    if (errors[j] > maxErrors) continue;
    let end = j;
    for (; j + 1 <= text.length && errors[j + 1] <= maxErrors; j++) if (errors[j + 1] < errors[end]) end = j + 1;
    ranges.push([starts[end], end]);
  }
  return ranges;
}

/** `spelled` without the spaces: Whisper cuts a word in two ("Нзайва Лоли") as often as it glues two together. */
function glue({ key, origin }) {
  const kept = Array.from(key, (_, i) => i).filter((i) => key[i] !== " ");
  return { key: kept.map((i) => key[i]).join(""), origin: kept.map((i) => origin[i]) };
}

// Short names need stronger evidence across a space: both words must contribute at least
// two letters, starting at a word boundary. "энд зайс" retains every letter of "энзай"
// in order, with an extra consonant and ending; "обмен за" only shares a suffix.
function splitShortNameMatches(name, text) {
  const words = [...text.matchAll(/[^ ]+/g)];
  // A four-letter prefix may still be missing the last letter of the five-letter name.
  const maxTailRemainder = name.length === 4 ? 2 : 1;
  const ranges = [];
  for (let i = 1; i < words.length; i++) {
    const left = words[i - 1][0];
    const right = words[i][0];
    if (left.length < 2 || right.length < 2 || left[0] !== name[0]) continue;
    for (let split = 2; split <= name.length - 2; split++) {
      const head = name.slice(0, split);
      const tail = name.slice(split);
      if (left.startsWith(head) && left.length <= head.length + 1 &&
          right.startsWith(tail) && right.length <= tail.length + maxTailRemainder) {
        ranges.push([words[i - 1].index, words[i].index + right.length]);
        break;
      }
    }
  }
  return ranges;
}

/** The [start, end) ranges of `text` where a keyword is found, widened to whole words, in order and not overlapping. */
export function findMatches(keywords, text) {
  const spelled = spell(text);
  const gluedText = glue(spelled);
  const found = keywords.flatMap(({ key, glued, maxErrors }) => {
    // Keep word boundaries for short queries: "обмен за" otherwise supplies "енза" for "энзай".
    const joinWords = glued.length >= 6 || (maxErrors > 0 && key.includes(" "));
    const [haystack, pattern] = joinWords ? [gluedText, glued] : [spelled, key];
    const ranges = approximateMatches(pattern, haystack.key, maxErrors);
    if (!joinWords && key.length >= MIN_LETTERS_FOR_ERRORS && !key.includes(" ")) {
      ranges.push(...splitShortNameMatches(key, spelled.key));
    }
    return ranges.map(([start, end]) => {
      let from = haystack.origin[start];
      let to = haystack.origin[end - 1] + 1;
      while (from > 0 && isLetter(text[from - 1])) from--;
      while (to < text.length && isLetter(text[to])) to++;
      return [from, to];
    });
  });
  const merged = [];
  for (const range of found.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}
// Whisper is told the keywords before it listens, so it spells them the way the user typed them ("вайлоли", not
// "valoli"). The model reads at most 224 tokens of such a prompt, and Cyrillic takes a token per 2-3 letters.
const PROMPT_MAX_CHARS = 300;

/** The keyword list as the text Whisper is given beforehand: the words separated by commas, as many as fit. */
export function whisperPrompt(text) {
  const words = text.split("\n").map((line) => line.replaceAll("*", "").trim()).filter((line) => /[\p{L}\p{N}]/u.test(line));
  let prompt = "";
  for (const word of words) {
    const next = prompt ? `${prompt}, ${word}` : word;
    if (next.length > PROMPT_MAX_CHARS) break;
    prompt = next;
  }
  return prompt;
}

// A line can be many seconds of speech, so its start is not when the word was said. Words come at an even
// pace, which puts the first keyword near its real time; the line's start stands in for a line without an end
// (the ones recognized before the end was kept).
const spokenAt = ({ at, end, text }, index) => (end > at ? at + (index / text.length) * (end - at) : at);

/** The transcript lines that contain a keyword: `at` is when the first one was said, `ranges` are to highlight. */
export function findMoments(lines, keywords) {
  if (!keywords.length) return [];
  return lines.flatMap((line) => {
    const ranges = findMatches(keywords, line.text);
    return ranges.length ? [{ ...line, at: spokenAt(line, ranges[0][0]), ranges }] : [];
  });
}
