import assert from "node:assert/strict";
import {
  DirectTranscription,
  decodePCM,
} from "../packages/transcription/direct.mjs";

// CPU time for 10 seconds of dual 24 kHz mono PCM16 in the Mac bridge.
// The native capture, VAD classifier, provider and transport are synthetic.
for (const frameSamples of [480, 1024]) {
  const frame = Int16Array.from(
    { length: frameSamples },
    (_, i) => (i * 13) % 32768,
  );
  const encoded = Buffer.from(frame.buffer).toString("base64");
  const frames = Math.ceil(240000 / frameSamples);
  const times = [];
  for (let sample = 0; sample < 8; sample++) {
    let packets = 0,
      vadFrames = 0;
    const direct = new DirectTranscription({});
    for (const role of ["interviewer", "candidate"]) {
      direct.active.set(role, {
        ready: true,
        bytes: 0,
        remainder: [],
        elapsed: 0,
        silence: 0,
        ws: {
          send(message) {
            assert.equal(JSON.parse(message).audio, encoded);
            packets++;
          },
        },
        vad: {
          voice() {
            vadFrames++;
            return false;
          },
        },
      });
    }
    const start = performance.now();
    for (let i = 0; i < frames; i++)
      for (const role of direct.active.keys())
        direct.pcm(role, decodePCM(encoded));
    const elapsed = performance.now() - start;
    assert.equal(packets, 2 * frames);
    assert.equal(vadFrames, 2 * Math.floor((frames * frameSamples) / 480));
    if (sample) times.push(elapsed);
  }
  console.log(
    "dual PCM, samples/packet=" + frameSamples,
    times.sort((a, b) => a - b)[3].toFixed(3),
    "ms",
  );
}
