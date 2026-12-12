import { test } from "node:test";
import assert from "node:assert/strict";
import { compileKeywords, findMatches, findMoments, whisperPrompt } from "../src/core/keywords.js";

const matches = (list, text) => findMatches(compileKeywords(list), text);

test("typing a partial split name shows the same complete highlight and timestamp", () => {
  const lines = [
    { at: 3059.208, end: 3061.888, text: "Ливан энд зайс, такой фрик." },
    { at: 4255, end: 4258, text: "Еще, Горилыч делает обмен за 50 тысяч!" },
  ];
  const full = findMoments(lines, compileKeywords("энзай"));
  assert.equal(full.length, 1);
  assert.deepEqual(full[0].ranges, [[6, 14]]);
  assert.deepEqual(findMoments(lines, compileKeywords("энза")), full);
});

test("a short name split into two words can contain an extra letter", () => {
  assert.deepEqual(matches("энзай", "Ливан энд зайс, такой фрик."), [[6, 14]]);
  assert.deepEqual(matches("энзай", "сделал обмен за 50 тысяч"), []);
});

test("a short nickname cannot borrow the end of one word and the start of the next", () => {
  assert.deepEqual(matches("энзай", "Еще, Горилыч делает обмен за 50 тысяч!"), []);
  assert.deepEqual(matches("энзай", "обмен за 50, затем nzai"), [[19, 23]]);
});

test("a word is found in any case, with е and ё alike", () => {
  assert.deepEqual(matches("Ёлка", "Новогодняя елка стоит"), [[11, 15]]);
});

test("a part of a word finds every word containing it, and the whole word is the match", () => {
  assert.deepEqual(matches("дом", "я с домик, на доме и Дома"), [[4, 9], [14, 18], [21, 25]]);
  assert.deepEqual(matches("донат", "задонатил и донатом"), [[0, 9], [12, 19]]); // the root is not at the start
  assert.deepEqual(matches("дом", "карта"), []);
});

test("a * is accepted and means nothing", () => {
  assert.deepEqual(matches("дом*", "на доме"), [[3, 7]]);
});

test("a phrase is found whatever punctuation is between its words", () => {
  assert.deepEqual(matches("тест на беременность", "Это тест, на беременность!"), [[4, 25]]);
});

test("overlapping matches of several keywords are merged", () => {
  assert.deepEqual(matches("кот\nкот спит", "кот спит"), [[0, 8]]);
});

test("lines without a letter match nothing", () => {
  assert.deepEqual(compileKeywords("\n  \n*\n"), []);
  assert.deepEqual(matches("a.b", "axb a.b"), [[4, 7]]); // special characters are taken literally
});

test("findMoments keeps the lines with a keyword and their ranges", () => {
  const lines = [{ at: 1, text: "привет" }, { at: 70, text: "Спасибо за донаты" }];
  assert.deepEqual(findMoments(lines, compileKeywords("донат")), [{ at: 70, text: "Спасибо за донаты", ranges: [[11, 17]] }]);
  assert.deepEqual(findMoments(lines, []), []);
});

test("a keyword in a long line is placed where in the line it is said", () => {
  const line = { at: 100, end: 120, text: "раз два три четыре пять домик шесть семь" }; // "домик" is at 24 of 40 characters
  assert.equal(findMoments([line], compileKeywords("домик"))[0].at, 112);
  const first = { ...line, text: "домик раз два три четыре пять шесть семь" };
  assert.equal(findMoments([first], compileKeywords("домик"))[0].at, 100);
  assert.equal(findMoments([{ ...line, end: null }], compileKeywords("домик"))[0].at, 100); // no end: the start of the line
});

test("a word written by Whisper in Latin letters, with a letter lost, is found", () => {
  const text = "это либо nzai valoli край либо ваня";
  assert.deepEqual(matches("вайлоли", text), [[14, 20]]);
  const [[from, to]] = matches("энзай вайлоли", text); // two errors are allowed, so a neighbouring word may stick to it
  assert.ok(from <= 9 && to === 20);
  assert.deepEqual(matches("вайлоликрай", text), [[14, 25]]); // a word Whisper split in two
});

test("a short keyword must match exactly", () => {
  assert.deepEqual(matches("кот", "кит и кто"), []);
});

test("a keyword with a letter wrong is not found in other words", () => {
  assert.deepEqual(matches("вайлол", "выложила валорант"), []);
  assert.deepEqual(matches("орбитка", "Ой, Ирбитка! с орбиткой"), [[4, 11], [15, 23]]); // the ending may change
});

test("the prompt for Whisper is the keywords in one line, as many as fit", () => {
  assert.equal(whisperPrompt("вайлоли\n\n * \n энзай*\nтест на беременность"), "вайлоли, энзай, тест на беременность");
  assert.equal(whisperPrompt(""), "");
  const long = Array.from({ length: 100 }, (_, i) => `слово${i}`).join("\n");
  assert.ok(whisperPrompt(long).length <= 300);
  assert.ok(whisperPrompt(long).startsWith("слово0, слово1, "));
});

test("a word cut in two by Whisper is found, and the whole of it is the match", () => {
  const text = "это либо Нзайва Лоли Край либо ваня";
  assert.deepEqual(matches("вайлоли", text), [[9, 20]]);
  assert.deepEqual(matches("вайлоли край", text), [[9, 25]]);
});

test("a keyword still being typed is found with a vowel lost, but not with another letter wrong", () => {
  assert.deepEqual(matches("вайл", "nzai valoli"), [[5, 11]]);
  assert.deepEqual(matches("донат", "доват и донт"), [[8, 12]]); // a consonant is not forgiven, a vowel is
});

test("English nicknames match their Russian spellings and Whisper variants in both directions", () => {
  assert.deepEqual(matches("enzzai", "привет энзай и ензай"), [[7, 12], [15, 20]]);
  assert.deepEqual(matches("энзай", "привет enzzai"), [[7, 13]]);
  assert.deepEqual(matches("ензай", "привет enzzai"), [[7, 13]]);
  assert.deepEqual(matches("enzzai", "обмен за 50, затем nzai"), [[19, 23]]);
  assert.deepEqual(matches("enzzai", "Ливан энд зайс, такой фрик."), [[6, 14]]);
  assert.deepEqual(matches("enzzai", "Еще, Горилыч делает обмен за 50 тысяч!"), []);

  assert.deepEqual(matches("whylollycry", "это вайлоликрай и вайлолликрай"), [[4, 15], [18, 30]]);
  assert.deepEqual(matches("вайлоликрай", "это whylollycry"), [[4, 15]]);
  assert.deepEqual(matches("вайлолликрай", "это whylollycry"), [[4, 15]]);
  assert.deepEqual(matches("whylollycry", "это либо nzai valoli край либо ваня"), [[14, 25]]);
});

test("English loanwords match Cyrillic transcriptions in both directions", () => {
  const pairs = [
    ["стрим", "stream"],
    ["твич", "twitch"],
    ["клатч", "clutch"],
    ["кринж", "cringe"],
    ["чек", "check"],
    ["лайк", "like"],
    ["найс", "nice"],
    ["шэдоу", "shadow"],
    ["кэри", "carry"],
    ["спидран", "speedrun"],
    ["буст", "boost"],
    ["ютуб", "youtube"],
    ["майнкрафт", "minecraft"],
    ["джокер", "joker"],
    ["гейм", "game"],
    ["файт", "fight"],
    ["клип", "clip"],
    ["крафт", "craft"],
    ["квест", "quest"],
    ["бокс", "box"],
    ["донат", "donate"],
    ["донейт", "donate"],
    ["экшн", "action"],
    ["челлендж", "challenge"],
    ["вайп", "wipe"],
    ["рейдж", "rage"],
    ["гугл", "google"],
  ];
  for (const [ru, en] of pairs) {
    assert.deepEqual(matches(ru, `тут ${en}!`), [[4, 4 + en.length]], `${ru} should match ${en}`);
    assert.deepEqual(matches(en, `тут ${ru}!`), [[4, 4 + ru.length]], `${en} should match ${ru}`);
  }
});

test("doubled letters match single ones without breaking two-letter abbreviations", () => {
  assert.deepEqual(matches("донат", "спасибо за доннат"), [[11, 17]]);
  assert.deepEqual(matches("челендж", "новый челлендж"), [[6, 14]]);
  assert.deepEqual(matches("кэрри", "хороший кэри"), [[8, 12]]);
  assert.deepEqual(matches("gg", "это игра, а не гг"), [[15, 17]]);
  assert.deepEqual(matches("гг", "это game, а не gg"), [[15, 17]]);
  assert.deepEqual(matches("1000", "получил 10, 100 и 1000 рублей"), [[18, 22]]);
  assert.deepEqual(matches("ааа", "просто мама и ааа!"), [[14, 17]]);
});

test("voiced/voiceless consonant swaps are forgiven on longer words but not on short ones", () => {
  assert.deepEqual(matches("дискорд", "зайди в дескорт"), [[8, 15]]);
  assert.deepEqual(matches("дело", "тело"), []);
  assert.deepEqual(matches("роза", "роса"), []);
  assert.deepEqual(matches("joker", "покер и брокер"), []);
});
