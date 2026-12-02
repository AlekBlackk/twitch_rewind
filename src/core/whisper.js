// Prepare Whisper's decoder context and turn each speech segment into timestamped phrases.
const LANGUAGES = {
  russian: { code: "ru", intro: "В этом эфире говорят про" },
  english: { code: "en", intro: "This stream talks about" },
};

/** Encode the glossary as preceding text, followed by the language and task for the new transcript. */
export function decoderStart(tokenizer, language, prompt) {
  const { code, intro } = LANGUAGES[language] ?? {};
  if (!prompt || !code) return undefined;

  return [
    ...tokenizer.convert_tokens_to_ids(["<|startofprev|>"]),
    ...tokenizer.encode(` ${intro}: ${prompt}.`, { add_special_tokens: false }),
    ...tokenizer.convert_tokens_to_ids(["<|startoftranscript|>", `<|${code}|>`, "<|transcribe|>"]),
  ];
}

/** Decode one VAD segment (at most 30 seconds) with phrase timestamps. */
export async function recognizeSpeech(recognizer, speech, language, prefix) {
  const options = { language, task: "transcribe", return_timestamps: true };
  if (!prefix) {
    // In auto mode Transformers.js 4.3.1 builds an English prefix. Its _generate_with_seek
    // spreads caller options last, so an explicit undefined clears that prefix for the base
    // generator. Omitting the key retains it. Recheck this merge order on library upgrades.
    if (!language) options.decoder_input_ids = undefined;
    return recognizer(speech, options);
  }

  // Transformers.js 4.3.1 includes the input prefix in generate() output.
  // Remove it before the pipeline's timestamp decoder sees ordinary prompt words.
  const { processor, model, tokenizer } = recognizer;
  const { chunk_length, hop_length, sampling_rate } = processor.feature_extractor.config;
  const { input_features } = await processor(speech);
  const generated = await model.generate({
    ...options, inputs: input_features, decoder_input_ids: prefix,
    num_frames: Math.floor(speech.length / hop_length),
  });
  const sequence = generated[0].tolist();
  const includesPrefix = prefix.every((token, index) => token === Number(sequence[index]));
  const tokens = includesPrefix ? sequence.slice(prefix.length) : sequence;
  const [, result] = tokenizer._decode_asr([{ tokens, stride: [speech.length / sampling_rate, 0, 0], is_last: true }], {
    time_precision: chunk_length / model.config.max_source_positions,
    return_timestamps: true,
    force_full_sequences: false,
  });
  return result;
}
