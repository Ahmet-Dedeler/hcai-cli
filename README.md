# hcai-cli

Agent-friendly CLI for [Hack Club AI](https://ai.hackclub.com/) and its allowlisted Replicate proxy.

It is built for coding agents as much as humans:

- `--help` on every command
- `--output json` for machine-readable results
- stdin and file inputs
- no required interactive prompts
- local API key config, plus environment variable support
- live model discovery from Hack Club AI endpoints
- Replicate allowlist discovery from the open-source `hackclub/ai` repo, with a bundled fallback

## Install

From this folder:

```bash
npm install
npm run build
npm link
```

`npm link` makes `hcai` available globally on this machine.

## Shell completion

Source the script for your shell in the current session:

```bash
# Bash
source <(hcai completion bash)

# Zsh (after compinit)
source <(hcai completion zsh)
```

`hcai completion` uses the shell named by `$SHELL` (Bash if unset).
Try Tab after `hcai `, `hcai speech `, `hcai models info ` or `hcai chat -m `.
Model suggestions come from the CLI's built-in defaults, not a live list.
Generating and using the scripts requires no API key or network access.

## Auth

The CLI checks credentials in this order:

1. `--api-key`
2. `HCAI_API_KEY`
3. `HACKCLUB_AI_API_KEY`
4. `HACK_CLUB_AI_KEY`
5. `REPLICATE_API_TOKEN`
6. `~/.hcai/config.json`

Save a key:

```bash
hcai auth login --api-key sk-hc-v1-...
hcai auth status
```

## Models

```bash
hcai models list
hcai models list --type chat
hcai models list --type image --details
hcai models list --type video --details
hcai models list --type embedding
hcai models list --type replicate
hcai models list --type text-to-speech
hcai models list --type speech-to-text
hcai models list --type music
hcai models list --type audio
hcai models list --type ocr
hcai models list --type image-utility
hcai models list --type image-upscaling
hcai models list --type replicate --output json
hcai models info '~openai/gpt-astra-latest' --output json
hcai models info --replicate resemble-ai/chatterbox-pro --output json
```

`--details` shows the catalog date and where a rolling alias points. Check the live list before picking a model. Video means the model advertises video output, not that Hack Club exposes the upstream video jobs API. Replicate models come from Hack Club's open-source allowlist.

## Chat

```bash
hcai chat "Write a tiny haiku about ship logs"
hcai chat --model google/gemini-helium --system "Be concise" "Explain pgvector"
cat prompt.txt | hcai chat
hcai chat "Return JSON only" --output json
hcai responses "Summarize this in one sentence" --system "Be concise"
```

`chat` and `responses` use `~openai/gpt-astra-latest`. For reproducible runs, pin a specific snapshot with `--model`. The CLI leaves the model's reasoning enabled and prints the answer by default.

Hack Club reserves quota for the maximum possible output before sending a request. `chat`, `responses` and `image` default to 8,192 output tokens rather than reserving the model's whole context. Change that with `--max-tokens`:

```bash
hcai chat --max-tokens 1024 "Explain how an index works"
```

## Images

```bash
hcai image "A small red robot reading under a desk lamp" --aspect-ratio 1:1
hcai image "A small red robot reading under a desk lamp" --aspect-ratio 1:1 --out robot.jpg
hcai image "Same robot, now closing the book" --reference robot.jpg --size 2K
hcai image "A cinematic wide shot of Istanbul at dawn" --aspect-ratio 16:9 --output json
```

`image` uses `google/gemini-nano-banana-3` at 2K by default. Repeat `--reference` to send multiple local images. To compare models, run the same prompt and references with `--model openai/gpt-5.4-image-2`.

Without `--out`, the CLI picks the extension from the response (for example `image_001.jpg`). `--out` sets a filename, it doesn't convert formats. Use `--raw` for the original API response.

## Embeddings

```bash
hcai embed "semantic search text" --output json
cat document.txt | hcai embed --model openai/text-embedding-3-large  # override the google/gemini-embedding-2 default
```

## Speech

`tts` and `speech synthesize` use `minimax/speech-2.8-hd` (~$0.08/request) and save audio locally:

```bash
hcai speech synthesize "Hello from Hack Club AI" --out hello.mp3
hcai tts "Inworld preset voice" --model inworld/tts-1.5-max --voice Ashley --out hello.mp3
hcai tts "Short alias for speech synthesize" --output json
cat script.txt | hcai speech synthesize --voice Deep_Voice_Man --emotion happy
```

Speech-to-text defaults to `vaibhavs10/incredibly-fast-whisper`. The CLI accepts either remote URLs or local files; local files are uploaded through Hack Club's Replicate file endpoint first.

```bash
hcai speech transcribe --audio meeting.mp3
hcai stt --audio https://example.com/audio.wav --output json
hcai speech transcribe --audio call.mp3 --out transcript.txt
```

The bare STT model slugs currently need versioned Replicate calls under the hood, so the wrapper handles that automatically.

## Music

`music generate` uses `google/lyria-4` (~$0.10/song). It collects the audio stream and saves an MP3. `--duration` is a prompt hint for Lyria 4. Use `--model meta/musicgen` for short clips or melody conditioning. Replicate models still use the prediction API.

```bash
hcai music generate "warm ambient piano loop" --out loop.mp3
hcai music generate "soft one second synth tone" --model meta/musicgen --duration 1 --out tone.wav
hcai music generate --model minimax/music-1.5 \
  --prompt "upbeat pop with bright synths" \
  --lyrics "[verse]\nhello hello\n[chorus]\nwe are online" \
  --out song.mp3
```

## Replicate

```bash
hcai replicate list
hcai replicate info minimax/speech-2.8-hd --output json
hcai replicate run minimax/speech-2.8-hd \
  --input '{"text":"Hello from Hack Club AI CLI.","emotion":"happy","voice_id":"Deep_Voice_Man","language_boost":"English","english_normalization":true}' \
  --output json
```

Download URL outputs directly:

```bash
hcai replicate run minimax/speech-2.8-hd \
  --input '{"text":"Saved audio","voice_id":"Deep_Voice_Man"}' \
  --out speech.mp3
```

For models with more complex bodies, pass the full Replicate prediction body:

```bash
hcai replicate run resemble-ai/chatterbox-pro \
  --body '{"input":{"voice":"William (Whispering)","prompt":"Hello"}}'
```

## OCR, Moderation, and Exa

These are first-class commands now. OCR and Exa are still closed beta on Hack Club AI, so you may get a 403 until access is enabled.

```bash
hcai ocr --image-url https://example.com/page.png --output json
hcai ocr --file scan.pdf --output json   # local image or PDF, sent inline as base64
hcai moderate "Check this user message for policy issues" --output json
hcai exa search --query "Hack Club AI proxy docs" --output json
hcai exa answer --query "What is pgvector?" --output json
```

## Jev (structured answers)

[Jev](https://docs.typesafe.ai/api) is TypeSafe's System One model: you give it some state and typed questions, and it answers each one with calibrated probabilities instead of free text. Good for routing, triage, and filters inside scripts. It's closed beta on Hack Club AI, and you're only billed for input tokens.

```bash
hcai jev "Help! My payouts have been failing for 3 days." --yes-no "Is this urgent?"
# yes_no: yes (0.95)

hcai jev --file ticket.txt \
  --choice "Which team should handle this?" --options billing,technical,sales \
  --score "How frustrated is the customer?" --levels "calm,annoyed,furious"

cat chat.json | hcai jev --json-state --yes-no "Does the user want to cancel?" --output json
hcai jev --questions-file questions.json --file state.txt --output json   # full questions map
hcai jev models
```

`--yes-no` can be repeated. `--model jev-preview` tries the preview release. The CLI retries TypeSafe's 429/503/529 overload responses with backoff.

## Raw API

Use `api` for endpoints that do not have a wrapper yet:

```bash
hcai api /stats --output json
hcai api /responses -X POST --body '{"model":"~openai/gpt-astra-latest","input":"Hello","max_output_tokens":1024}' --output json
```

## Notes For Agents

Prefer JSON when scripting:

```bash
hcai models list --type replicate --output json
hcai models list --type text-to-speech --output json
hcai chat "Short answer only: what is 2+2?" --output json
```

`hcai stats` shows request and token totals. A 402 can mean there's too little daily quota left for the requested output limit. A 429 can mean rate limiting or the daily cap.

Use `--timeout` for long image or Replicate jobs:

```bash
hcai replicate run google/lyria-2 --input-file input.json --timeout 600 --output json
```

Use first-class wrappers (`image`, `tts`, `stt`, `music`) when they fit. Drop down to `replicate run` for specialized models such as voice cloning, sound isolation, background removal, OCR, or upscaling.
