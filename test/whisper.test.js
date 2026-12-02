import test from "node:test";
import assert from "node:assert/strict";
import { decoderStart, recognizeSpeech } from "../src/core/whisper.js";

test("empty glossary keeps the selected language prefix under pipeline control", async () => {
  for (const language of ["russian", "english"]) {
    const prefix = decoderStart(null, language, "");
    const options = await recognizeSpeech((_, options) => options, new Float32Array(), language, prefix);
    assert.deepEqual(options, { language, task: "transcribe", return_timestamps: true });
  }
});

test("only generated tokens reach the timestamp decoder, including a spoken glossary word", async () => {
  const prefix = [10, 42, 11, 12, 13];
  const processor = Object.assign(async () => ({ input_features: {} }), {
    feature_extractor: { config: { chunk_length: 30, hop_length: 160, sampling_rate: 16000 } },
  });
  for (const spoken of [42, 73]) {
    const output = [1000n, BigInt(spoken), 1050n];
    const model = {
      config: { max_source_positions: 1500 },
      async generate(options) {
        assert.deepEqual(options.decoder_input_ids, prefix);
        return [{ tolist: () => [...prefix.map(BigInt), ...output] }];
      },
    };
    const tokenizer = {
      _decode_asr([segment], options) {
        assert.deepEqual(segment.tokens, output);
        assert.equal(options.time_precision, 0.02);
        assert.deepEqual(segment.stride, [1, 0, 0]);
        return ["", { chunks: [] }];
      },
    };
    const result = await recognizeSpeech({ model, tokenizer, processor }, new Float32Array(16000), "russian", prefix);
    assert.deepEqual(result, { chunks: [] });
  }
});
