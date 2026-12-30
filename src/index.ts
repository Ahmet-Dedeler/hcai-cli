#!/usr/bin/env node
import { Command } from "commander";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { completionScript } from "./completion.js";
import {
  VERSION,
  getConfigPath,
  maskKey,
  readConfig,
  removeConfig,
  requireApiKey,
  resolveGlobalOptions,
  writeConfig,
} from "./config.js";
import { request, requestForm, requestJson } from "./http.js";
import { dataUrlExtension, downloadUrl, print, readText, writeBinaryDataUrl } from "./io.js";
import {
  DEFAULT_MODELS,
  classifyRegularModel,
  fetchEmbeddingModels,
  fetchRegularModels,
  fetchReplicateCategories,
  flattenReplicate,
} from "./models.js";
import type { ChatMessage, GlobalOptions, HackClubModel, ModelsResponse, OutputMode } from "./types.js";
import { HcaiError } from "./types.js";

const program = new Command();

program
  .name("hcai")
  .description("Agent-friendly CLI for Hack Club AI and its Replicate proxy.")
  .version(VERSION)
  .option("--api-key <key>", "Hack Club AI API key. Also reads HCAI_API_KEY, HACKCLUB_AI_API_KEY, HACK_CLUB_AI_KEY, or REPLICATE_API_TOKEN.")
  .option("--base-url <url>", "Hack Club AI proxy base URL.", "https://ai.hackclub.com/proxy/v1")
  .option("-o, --output <mode>", "Output mode: text or json.", "text")
  .option("--timeout <seconds>", "Request timeout in seconds.", "300")
  .option("--verbose", "Print request diagnostics to stderr.");

const getOptions = (): GlobalOptions => {
  const raw = program.opts<{
    apiKey?: string;
    baseUrl?: string;
    output?: OutputMode;
    timeout?: string;
    verbose?: boolean;
  }>();
  if (raw.output !== "text" && raw.output !== "json") {
    throw new HcaiError("Invalid --output. Use `text` or `json`.", 2);
  }
  return resolveGlobalOptions(raw);
};

const auth = program.command("auth").description("Manage local Hack Club AI API key config.");

auth
  .command("login")
  .description("Save an API key to ~/.hcai/config.json.")
  .option("--api-key <key>", "Hack Club AI API key.")
  .action((flags: { apiKey: string }) => {
    const apiKey = flags.apiKey || program.opts<{ apiKey?: string }>().apiKey;
    if (!apiKey) {
      throw new HcaiError("No API key provided.", 2, "Run: hcai auth login --api-key sk-hc-v1-...");
    }
    const current = readConfig();
    writeConfig({ ...current, apiKey });
    print({ status: "saved", configPath: getConfigPath(), apiKey: maskKey(apiKey) }, getOptions().output);
  });

auth
  .command("status")
  .description("Show where the active API key is coming from.")
  .action(() => {
    const options = getOptions();
    const envKey =
      process.env.HCAI_API_KEY ||
      process.env.HACKCLUB_AI_API_KEY ||
      process.env.HACK_CLUB_AI_KEY ||
      process.env.REPLICATE_API_TOKEN;
    const config = readConfig();
    const key = options.apiKey;
    print(
      {
        authenticated: Boolean(key),
        source: program.opts().apiKey ? "flag" : envKey ? "environment" : config.apiKey ? getConfigPath() : null,
        apiKey: key ? maskKey(key) : null,
        baseUrl: options.baseUrl,
      },
      options.output,
    );
  });

auth
  .command("logout")
  .description("Remove ~/.hcai/config.json.")
  .action(() => {
    removeConfig();
    print({ status: "removed", configPath: getConfigPath() }, getOptions().output);
  });

const models = program.command("models").description("List or inspect available models.");

models
  .command("list", { isDefault: true })
  .description("List available models by output type.")
  .option("-t, --type <type>", "all, chat, image, video, embedding, replicate, text-to-speech, speech-to-text, music, audio, ocr, image-utility, or image-upscaling.", "all")
  .option("--details", "Include catalog dates, alias targets, descriptions and parameter counts.")
  .action(async (flags: { type: string; details?: boolean }) => {
    const options = getOptions();
    const type = normalizeModelType(flags.type);
    const rows: Array<Record<string, unknown>> = [];

    if (["all", "chat", "image", "video", "music", "audio"].includes(type)) {
      const regular = await fetchRegularModels(options);
      for (const model of regular) {
        const modelType = classifyRegularModel(model);
        if (type !== "all" && type !== modelType) continue;
        rows.push(modelRow(model, modelType, flags.details));
      }
    }

    if (type === "all" || type === "embedding") {
      const embedding = await fetchEmbeddingModels(options);
      for (const model of embedding) rows.push(modelRow(model, "embedding", flags.details));
    }

    if (type === "all" || type === "replicate" || isReplicateCategoryType(type)) {
      const replicate = flattenReplicate(await fetchReplicateCategories());
      for (const model of replicate) {
        if (isReplicateCategoryType(type) && categoryType(model.category) !== type) continue;
        rows.push({
          id: model.id,
          type: model.type,
          category: model.category,
          costPerRequest: model.costPerRequest,
        });
      }
    }

    print(rows, options.output);
  });

models
  .command("info")
  .description("Inspect a regular or Replicate model.")
  .argument("<model>", `Model ID, e.g. ${DEFAULT_MODELS.image} or ${DEFAULT_MODELS.speech}.`)
  .option("--replicate", "Treat the model ID as a Replicate model and query Replicate metadata.")
  .action(async (model: string, flags: { replicate?: boolean }) => {
    const options = getOptions();
    if (flags.replicate) {
      const [owner, name] = splitModelId(model);
      const data = await requestJson<unknown>(options, { path: `/replicate/models/${owner}/${name}` });
      print(data, options.output);
      return;
    }

    const all = [...(await fetchRegularModels(options)), ...(await fetchEmbeddingModels(options))];
    const found = all.find((entry) => entry.id === model);
    if (!found) throw new HcaiError(`Model not found in live regular model list: ${model}`, 1, "For Replicate metadata, use: hcai models info --replicate owner/model");
    print(found, options.output);
  });

program
  .command("chat")
  .description("Run a chat completion.")
  .argument("[prompt...]", "Prompt text. If omitted, stdin is used.")
  .option("-m, --model <model>", "Model ID.", DEFAULT_MODELS.chat)
  .option("--message <message>", "Additional user message. Repeatable.", collect, [])
  .option("--system <text>", "System prompt.")
  .option("--file <path>", "Read prompt from a file, or '-' for stdin.")
  .option("--temperature <number>", "Sampling temperature.")
  .option("--max-tokens <number>", "Maximum output tokens, including reasoning.", "8192")
  .option("--reasoning", "Include reasoning in the provider response when available.")
  .option("--stream", "Stream assistant text as it arrives.")
  .option("--raw", "Print the raw API response instead of extracting assistant text.")
  .action(async (promptParts: string[], flags: Record<string, unknown>) => {
    const options = getOptions();
    const prompt = await readText(promptParts.join(" ") || undefined, flags.file as string | undefined);
    const messages: ChatMessage[] = [];
    if (typeof flags.system === "string") messages.push({ role: "system", content: flags.system });
    messages.push({ role: "user", content: prompt });
    for (const message of (flags.message as string[] | undefined) || []) {
      messages.push({ role: "user", content: message });
    }

    const body: Record<string, unknown> = {
      model: flags.model,
      messages,
      stream: Boolean(flags.stream),
    };
    if (!flags.reasoning) body.reasoning = { exclude: true };
    maybeNumber(body, "temperature", flags.temperature);
    maybeNumber(body, "max_tokens", flags.maxTokens);

    if (flags.stream) {
      const response = await request(options, { method: "POST", path: "/chat/completions", body });
      await streamChatResponse(response, options.output === "json");
      return;
    }

    const data = await requestJson<Record<string, unknown>>(options, { method: "POST", path: "/chat/completions", body });
    if (flags.raw || options.output === "json") print(data, options.output);
    else print(extractAssistantText(data), "text");
  });

program
  .command("image")
  .description("Generate an image through Hack Club AI image-capable chat models.")
  .argument("[prompt...]", "Image prompt. If omitted, stdin is used.")
  .option("-m, --model <model>", "Image model ID.", DEFAULT_MODELS.image)
  .option("--file <path>", "Read prompt from a file, or '-' for stdin.")
  .option("--reference <path>", "Local reference image for editing or consistency. Repeatable.", collect, [])
  .option("--size <tier>", "Image resolution tier, e.g. 1K, 2K or 4K. Defaults to 2K for Nano Banana 3.")
  .option("--max-tokens <number>", "Maximum output tokens.", "8192")
  .option("--aspect-ratio <ratio>", "Aspect ratio, e.g. 1:1, 16:9, 9:16.", "1:1")
  .option("--out <path>", "Write the first image to a specific local file.")
  .option("--out-dir <dir>", "Directory for generated image files. Defaults to current directory.", ".")
  .option("--out-prefix <prefix>", "Filename prefix when using --out-dir.", "image")
  .option("--raw", "Print raw API response with base64 data URLs.")
  .action(async (promptParts: string[], flags: Record<string, unknown>) => {
    const options = getOptions();
    const prompt = await readText(promptParts.join(" ") || undefined, flags.file as string | undefined);
    const references = (flags.reference as string[]).map((path) => {
      const mime = DOCUMENT_MIME_TYPES[extname(path).toLowerCase()];
      if (!mime?.startsWith("image/")) throw new HcaiError(`Unsupported reference image: ${path}`, 2);
      const url = `data:${mime};base64,${readFileSync(path).toString("base64")}`;
      return { type: "image_url", image_url: { url } };
    });
    const content = references.length ? [{ type: "text", text: prompt }, ...references] : prompt;
    const body: Record<string, unknown> = {
      model: flags.model,
      messages: [{ role: "user", content }],
      modalities: ["image", "text"],
      image_config: {
        aspect_ratio: flags.aspectRatio,
        image_size: flags.size || (flags.model === DEFAULT_MODELS.image ? "2K" : undefined),
      },
      stream: false,
    };
    maybeNumber(body, "max_tokens", flags.maxTokens);

    const data = await requestJson<Record<string, unknown>>(options, { method: "POST", path: "/chat/completions", body });
    if (flags.raw) {
      print(data, options.output);
      return;
    }
    const result = extractImages(data);
    const saved = saveExtractedImages(result.images, {
      out: flags.out as string | undefined,
      outDir: String(flags.outDir || "."),
      outPrefix: String(flags.outPrefix || "image"),
    });
    if (!saved.length) throw new HcaiError("No image returned.", 1, result.content || "Use --raw to inspect the response.");
    print({ content: result.content, saved, count: saved.length }, options.output);
  });

program
  .command("embed")
  .description("Generate embeddings for text.")
  .argument("[text...]", "Text to embed. If omitted, stdin is used.")
  .option("-m, --model <model>", "Embedding model ID.", DEFAULT_MODELS.embedding)
  .option("--file <path>", "Read text from a file, or '-' for stdin.")
  .action(async (textParts: string[], flags: Record<string, unknown>) => {
    const options = { ...getOptions(), output: "json" as const };
    const input = await readText(textParts.join(" ") || undefined, flags.file as string | undefined);
    const data = await requestJson<unknown>(options, {
      method: "POST",
      path: "/embeddings",
      body: { model: flags.model, input },
    });
    print(data, options.output);
  });

const speech = program.command("speech").description("Speech tools backed by Hack Club AI Replicate models.");

speech
  .command("synthesize")
  .alias("generate")
  .description("Generate speech/audio from text.")
  .argument("[text...]", "Text to synthesize. If omitted, stdin is used.")
  .option("-m, --model <model>", "Text-to-speech Replicate model. HD costs ~$0.08/request.", DEFAULT_MODELS.speech)
  .option("--text <text>", "Text to synthesize.")
  .option("--text-file <path>", "Read text from a file, or '-' for stdin.")
  .option("--voice <id>", "Voice ID/name. MiniMax default: Deep_Voice_Man.", "Deep_Voice_Man")
  .option("--emotion <emotion>", "MiniMax emotion, e.g. auto, happy, sad, angry.", "auto")
  .option("--language <language>", "MiniMax language boost.", "English")
  .option("--speed <number>", "Speech speed multiplier.")
  .option("--volume <number>", "Speech volume.")
  .option("--pitch <number>", "Speech pitch.")
  .option("--format <format>", "Audio format, usually mp3 or wav.", "mp3")
  .option("--sample-rate <hz>", "Sample rate in Hz.")
  .option("--bitrate <bps>", "Bitrate in bps.")
  .option("--channel <channel>", "mono or stereo.", "mono")
  .option("--subtitles", "Request subtitle/timing metadata if the model supports it.")
  .option("--input <json>", "Extra model input JSON merged into the generated input.")
  .option("--out <path>", "Save audio to this file. Defaults to speech_<timestamp>.<format>.")
  .option("--raw", "Print raw prediction response without downloading.")
  .action(runSpeechSynthesize);

program
  .command("tts")
  .description("Alias for `hcai speech synthesize`.")
  .argument("[text...]", "Text to synthesize. If omitted, stdin is used.")
  .option("-m, --model <model>", "Text-to-speech Replicate model. HD costs ~$0.08/request.", DEFAULT_MODELS.speech)
  .option("--text <text>", "Text to synthesize.")
  .option("--text-file <path>", "Read text from a file, or '-' for stdin.")
  .option("--voice <id>", "Voice ID/name. MiniMax default: Deep_Voice_Man.", "Deep_Voice_Man")
  .option("--emotion <emotion>", "MiniMax emotion, e.g. auto, happy, sad, angry.", "auto")
  .option("--language <language>", "MiniMax language boost.", "English")
  .option("--speed <number>", "Speech speed multiplier.")
  .option("--volume <number>", "Speech volume.")
  .option("--pitch <number>", "Speech pitch.")
  .option("--format <format>", "Audio format, usually mp3 or wav.", "mp3")
  .option("--out <path>", "Save audio to this file. Defaults to speech_<timestamp>.<format>.")
  .option("--raw", "Print raw prediction response without downloading.")
  .action(runSpeechSynthesize);

speech
  .command("transcribe")
  .description("Transcribe or translate speech from an audio URL or local file.")
  .requiredOption("--audio <url-or-path>", "Audio URL or local audio file path.")
  .option("-m, --model <model>", "Speech-to-text Replicate model.", DEFAULT_MODELS.transcription)
  .option("--task <task>", "Whisper task: transcribe or translate.", "transcribe")
  .option("--language <language>", "Spoken language hint, or None for auto.", "None")
  .option("--timestamp <mode>", "Whisper timestamp mode, e.g. chunk or word.", "chunk")
  .option("--batch-size <number>", "Whisper batch size.")
  .option("--diarize", "Enable diarization for incredibly-fast-whisper.")
  .option("--hf-token <token>", "Hugging Face token for diarization.")
  .option("--out <path>", "Write extracted transcript text to a file.")
  .option("--raw", "Print raw prediction response.")
  .action(runSpeechTranscribe);

program
  .command("stt")
  .description("Alias for `hcai speech transcribe`.")
  .requiredOption("--audio <url-or-path>", "Audio URL or local audio file path.")
  .option("-m, --model <model>", "Speech-to-text Replicate model.", DEFAULT_MODELS.transcription)
  .option("--task <task>", "Whisper task: transcribe or translate.", "transcribe")
  .option("--language <language>", "Spoken language hint, or None for auto.", "None")
  .option("--timestamp <mode>", "Whisper timestamp mode, e.g. chunk or word.", "chunk")
  .option("--out <path>", "Write extracted transcript text to a file.")
  .option("--raw", "Print raw prediction response.")
  .action(runSpeechTranscribe);

const music = program.command("music").description("Generate music with Lyria or a Replicate model.");

music
  .command("generate")
  .description("Generate music from a prompt.")
  .argument("[prompt...]", "Music prompt. If omitted, stdin is used.")
  .option("-m, --model <model>", "Music model. Lyria 4 costs ~$0.10/song.", DEFAULT_MODELS.music)
  .option("--prompt <text>", "Music prompt.")
  .option("--prompt-file <path>", "Read prompt from a file, or '-' for stdin.")
  .option("--negative-prompt <text>", "What to avoid. Supported by google/lyria-2.")
  .option("--lyrics <text>", "Lyrics. Required by minimax/music-1.5.")
  .option("--lyrics-file <path>", "Read lyrics from a file, or '-' for stdin.")
  .option("--duration <seconds>", "Requested duration (prompt hint for Lyria 4, exact for meta/musicgen).")
  .option("--seed <number>", "Random seed.")
  .option("--input-audio <url-or-path>", "Reference audio URL/path for meta/musicgen melody/continuation.")
  .option("--continuation", "Continue from --input-audio for meta/musicgen.")
  .option("--format <format>", "Output format hint, e.g. mp3 or wav.")
  .option("--input <json>", "Extra model input JSON merged into the generated input.")
  .option("--out <path>", "Save generated audio to this file. Defaults to music_<timestamp>.<ext>.")
  .option("--raw", "Print raw stream events or prediction response without saving.")
  .action(runMusicGenerate);

program
  .command("stats")
  .description("Show token and spend stats for the active API key.")
  .action(async () => {
    const options = getOptions();
    const data = await requestJson<unknown>(options, { path: "/stats" });
    print(data, options.output);
  });

program
  .command("ocr")
  .description("Run Mistral OCR through Hack Club AI (closed beta).")
  .option("--image-url <url>", "HTTPS image URL or base64 data URI.")
  .option("--document-url <url>", "HTTPS document URL or base64 data URI.")
  .option("--file <path>", "Local image or PDF; sent inline as a base64 data URI.")
  .option("--file-id <id>", "Mistral file ID.")
  .option("-m, --model <model>", "OCR model.", "mistral-ocr-latest")
  .option("--pages <pages>", "Comma-separated page numbers to process.")
  .option("--table-format <format>", "markdown or html.", "markdown")
  .option("--include-image-base64", "Include base64 image payloads in the response.")
  .option("--body <json>", "Full OCR request JSON. Overrides document flags.")
  .option("--body-file <path>", "Read full OCR request JSON from a file, or '-' for stdin.")
  .action(async (flags: Record<string, unknown>) => {
    const options = getOptions();
    const body = await resolveOcrBody(flags);
    const data = await requestJson<unknown>(options, { method: "POST", path: "/ocr", body });
    print(data, options.output);
  });

program
  .command("moderate")
  .alias("moderations")
  .description("Run OpenAI moderation through Hack Club AI.")
  .argument("[text...]", "Text to moderate. If omitted, stdin is used.")
  .option("--input <text>", "Text to moderate.")
  .option("--file <path>", "Read text from a file, or '-' for stdin.")
  .option("-m, --model <model>", "Moderation model.", "omni-moderation-latest")
  .action(async (textParts: string[], flags: Record<string, unknown>) => {
    const options = getOptions();
    const input = await readText(
      (flags.input as string | undefined) || textParts.join(" ") || undefined,
      flags.file as string | undefined,
    );
    const data = await requestJson<unknown>(options, {
      method: "POST",
      path: "/moderations",
      body: { model: flags.model, input },
    });
    print(data, options.output);
  });

program
  .command("responses")
  .description("Run an OpenAI-style /responses request through Hack Club AI.")
  .argument("[prompt...]", "Prompt text. If omitted, stdin is used.")
  .option("-m, --model <model>", "Model ID.", DEFAULT_MODELS.chat)
  .option("--system <text>", "System instructions.")
  .option("--file <path>", "Read prompt from a file, or '-' for stdin.")
  .option("--temperature <number>", "Sampling temperature.")
  .option("--max-tokens <number>", "Maximum output tokens, including reasoning.", "8192")
  .option("--reasoning", "Include reasoning in printed output when available.")
  .option("--stream", "Stream assistant text as it arrives.")
  .option("--raw", "Print the raw API response.")
  .action(async (promptParts: string[], flags: Record<string, unknown>) => {
    const options = getOptions();
    const prompt = await readText(promptParts.join(" ") || undefined, flags.file as string | undefined);
    const body: Record<string, unknown> = {
      model: flags.model,
      input: prompt,
      stream: Boolean(flags.stream),
    };
    if (typeof flags.system === "string") body.instructions = flags.system;
    maybeNumber(body, "temperature", flags.temperature);
    maybeNumber(body, "max_output_tokens", flags.maxTokens);

    if (flags.stream) {
      const response = await request(options, { method: "POST", path: "/responses", body });
      await streamResponsesResponse(response, options.output === "json", Boolean(flags.reasoning));
      return;
    }

    const data = await requestJson<Record<string, unknown>>(options, { method: "POST", path: "/responses", body });
    if (flags.raw || options.output === "json") print(data, options.output);
    else print(extractResponsesText(data, Boolean(flags.reasoning)), "text");
  });

const exa = program.command("exa").description("Exa search tools through Hack Club AI (closed beta).");

for (const endpoint of ["search", "findSimilar", "contents", "answer"] as const) {
  exa
    .command(endpoint)
    .description(`Proxy Exa /${endpoint}.`)
    .option("--body <json>", "Full Exa request JSON.")
    .option("--body-file <path>", "Read request JSON from a file, or '-' for stdin.")
    .option("--query <text>", "Shortcut for search/answer query.")
    .option("--url <url>", "Shortcut for findSimilar url.")
    .option("--urls <urls>", "Comma-separated URLs for contents.")
    .option("--stream", "Request a streaming response when supported.")
    .action(async (flags: Record<string, unknown>) => {
      const options = getOptions();
      const body = await resolveExaBody(endpoint, flags);
      const data = await requestJson<unknown>(options, {
        method: "POST",
        path: `/exa/${endpoint}`,
        body,
      });
      print(data, options.output);
    });
}

const jev = program
  .command("jev")
  .description("Structured yes/no, choice, and score answers from TypeSafe's Jev (closed beta).");

jev
  .command("ask", { isDefault: true })
  .description("Ask Jev typed questions about some state (text or JSON).")
  .argument("[state...]", "Content to evaluate. If omitted, stdin is used.")
  .option("--file <path>", "Read state from a file, or '-' for stdin.")
  .option("--json-state", "Parse the state as JSON (chat logs, records, app state) instead of sending it as text.")
  .option("-m, --model <model>", "Jev model: jev-latest or jev-preview.", "jev-latest")
  .option("--yes-no <question>", "Yes/no question; answers with a 0-1 probability of yes. Repeatable.", collect, [])
  .option("--choice <question>", "Pick one option. Needs --options.")
  .option("--options <list>", "Comma-separated options for --choice.")
  .option("--score <question>", "Rate along ordered levels. Needs --levels.")
  .option("--levels <list>", "Comma-separated levels for --score, lowest first, 2-10 entries.")
  .option("--questions <json>", "Full questions map JSON. Merged with shortcut flags.")
  .option("--questions-file <path>", "Read the questions map JSON from a file.")
  .option("--body <json>", "Full Jev request JSON. Overrides everything else.")
  .option("--body-file <path>", "Read the full Jev request JSON from a file, or '-' for stdin.")
  .addHelpText(
    "after",
    `
Examples:
  hcai jev "Help! My payouts have been failing for 3 days." --yes-no "Is this urgent?"
  hcai jev --file ticket.txt --choice "Which team?" --options billing,technical,sales
  hcai jev "This is the third time I'm asking" --score "How frustrated?" --levels "calm,annoyed,furious"`,
  )
  .action(async (stateParts: string[], flags: Record<string, unknown>) => {
    const options = getOptions();
    const body = await resolveJevBody(stateParts, flags);
    const data = await requestJson<Record<string, unknown>>(options, {
      method: "POST",
      path: "/jev/systemone",
      body,
      // TypeSafe asks clients to back off and retry on overload.
      retryStatuses: [429, 502, 503, 529],
    });
    if (options.output === "json") print(data, "json");
    else print(formatJevAnswers(data), "text");
  });

jev
  .command("models")
  .description("List Jev models.")
  .action(async () => {
    const options = getOptions();
    const data = await requestJson<{ models?: Array<Record<string, unknown>> }>(options, { path: "/jev/models" });
    if (options.output === "json") print(data, "json");
    else print(data.models || [], "text");
  });

const replicate = program.command("replicate").description("Use Hack Club AI's allowlisted Replicate proxy.");

replicate
  .command("list")
  .description("List Replicate models allowed by Hack Club AI source.")
  .action(async () => {
    const options = getOptions();
    print(flattenReplicate(await fetchReplicateCategories()), options.output);
  });

replicate
  .command("info")
  .description("Fetch Replicate metadata for an allowlisted model.")
  .argument("<model>", "Replicate model ID, e.g. resemble-ai/chatterbox-pro.")
  .action(async (model: string) => {
    const options = getOptions();
    const [owner, name] = splitModelId(model);
    const data = await requestJson<unknown>(options, { path: `/replicate/models/${owner}/${name}` });
    print(data, options.output);
  });

replicate
  .command("run")
  .description("Run an allowlisted Replicate model.")
  .argument("<model>", "Replicate model ID, e.g. resemble-ai/chatterbox-pro.")
  .option("--input <json>", "JSON object to send as Replicate input.")
  .option("--input-file <path>", "Read JSON input from a file, or '-' for stdin.")
  .option("--body <json>", "Full Replicate prediction body. Overrides --input.")
  .option("--body-file <path>", "Read full prediction body from a file, or '-' for stdin.")
  .option("--no-wait", "Do not send Prefer: wait.")
  .option("--out <path>", "Download string URL output to this local path.")
  .action(async (model: string, flags: Record<string, unknown>) => {
    const options = getOptions();
    const [owner, name] = splitModelId(model);
    const body = await resolveReplicateBody(flags);
    const headers: Record<string, string> = {};
    if (flags.wait !== false) headers.Prefer = "wait";
    const data = await requestJson<Record<string, unknown>>(options, {
      method: "POST",
      path: `/replicate/models/${owner}/${name}/predictions`,
      body,
      headers,
    });

    if (typeof flags.out === "string") {
      const url = typeof data.output === "string" ? data.output : undefined;
      if (!url?.startsWith("http")) {
        throw new HcaiError("Replicate output is not a downloadable URL string.", 1, "Use --output json to inspect the raw output shape.");
      }
      await downloadUrl(url, flags.out);
      data.savedTo = flags.out;
    }

    print(data, options.output);
  });

program
  .command("api")
  .description("Raw API escape hatch for new Hack Club AI endpoints.")
  .argument("<path>", "Path under the proxy base URL, e.g. /responses or /ocr.")
  .option("-X, --method <method>", "HTTP method.", "GET")
  .option("--body <json>", "JSON request body.")
  .option("--body-file <path>", "Read JSON body from a file, or '-' for stdin.")
  .option("--no-auth", "Skip Authorization header.")
  .action(async (path: string, flags: Record<string, unknown>) => {
    const options = getOptions();
    const body = await resolveJsonMaybe(flags.body as string | undefined, flags.bodyFile as string | undefined);
    const data = await requestJson<unknown>(options, {
      method: String(flags.method || "GET").toUpperCase(),
      path,
      body,
      auth: flags.auth !== false,
    });
    print(data, options.output);
  });

program
  .command("completion")
  .description("Print a Bash or Zsh completion script.")
  .argument("[shell]", "bash or zsh", basename(process.env.SHELL || "bash"))
  .action((shell: string) => {
    if (shell !== "bash" && shell !== "zsh") throw new HcaiError("Expected bash or zsh.", 1);
    process.stdout.write(completionScript(program, shell));
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  if (error instanceof HcaiError) {
    process.stderr.write(`hcai: ${error.message}\n`);
    if (error.hint) process.stderr.write(`${error.hint}\n`);
    process.exit(error.exitCode);
  }
  process.stderr.write(`hcai: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});

type ModelListType =
  | "all"
  | "chat"
  | "image"
  | "video"
  | "embedding"
  | "replicate"
  | "text-to-speech"
  | "speech-to-text"
  | "music"
  | "audio"
  | "ocr"
  | "image-utility"
  | "image-upscaling";

async function runSpeechSynthesize(textParts: string[], flags: Record<string, unknown>): Promise<void> {
  const options = getOptions();
  const model = String(flags.model);
  const text = await readText(
    (flags.text as string | undefined) || textParts.join(" ") || undefined,
    flags.textFile as string | undefined,
  );

  const input =
    model.startsWith("inworld/")
      ? buildInworldSpeechInput(text, flags)
      : model === "resemble-ai/chatterbox-pro"
        ? buildChatterboxInput(text, flags)
        : buildMinimaxSpeechInput(text, flags);
  Object.assign(input, await resolveJsonMaybe(flags.input as string | undefined, undefined));

  const data = await runReplicateModel(model, { input });
  if (flags.raw) {
    print(data, options.output);
    return;
  }

  const url = extractDownloadableUrl(data);
  if (!url) throw new HcaiError("Speech model did not return a downloadable URL.", 1, "Use --raw --output json to inspect the model response.");
  const out = String(flags.out || defaultOutputPath("speech", String(flags.format || extensionFromUrl(url) || "mp3")));
  await downloadUrl(url, out);
  print(compactPrediction(data, { saved: out, output: url }), options.output);
}

async function runSpeechTranscribe(flags: Record<string, unknown>): Promise<void> {
  const options = getOptions();
  const model = String(flags.model);
  const audio = await resolveAudioInput(String(flags.audio));
  const input: Record<string, unknown> =
    model === "nvidia/parakeet-rnnt-1.1b"
      ? { audio_file: audio }
      : {
          audio,
          task: flags.task || "transcribe",
          language: flags.language || "None",
          timestamp: flags.timestamp || "chunk",
        };

  maybeNumber(input, "batch_size", flags.batchSize);
  if (flags.diarize) input.diarise_audio = true;
  if (flags.hfToken) input.hf_token = flags.hfToken;

  const data = await runReplicateModel(model, { input });
  if (flags.raw || options.output === "json") {
    print(data, options.output);
    return;
  }

  const transcript = extractTranscript(data);
  if (typeof flags.out === "string") writeFileSync(flags.out, transcript, "utf8");
  print(transcript || data, "text");
}

async function runMusicGenerate(promptParts: string[], flags: Record<string, unknown>): Promise<void> {
  const options = getOptions();
  const model = String(flags.model);
  const prompt = await readText(
    (flags.prompt as string | undefined) || promptParts.join(" ") || undefined,
    flags.promptFile as string | undefined,
  );
  if (model.startsWith("google/lyria-") && model !== "google/lyria-2") {
    return runLyria(options, model, prompt, flags);
  }
  const input: Record<string, unknown> =
    model === "minimax/music-1.5"
      ? await buildMinimaxMusicInput(prompt, flags)
      : model === "meta/musicgen"
        ? await buildMetaMusicGenInput(prompt, flags)
        : buildLyriaInput(prompt, flags);
  Object.assign(input, await resolveJsonMaybe(flags.input as string | undefined, undefined));

  const data = await runReplicateModel(model, { input });
  if (flags.raw) {
    print(data, options.output);
    return;
  }

  const url = extractDownloadableUrl(data);
  if (!url) throw new HcaiError("Music model did not return a downloadable URL.", 1, "Use --raw --output json to inspect the model response.");
  const out = String(flags.out || defaultOutputPath("music", String(flags.format || extensionFromUrl(url) || "mp3")));
  await downloadUrl(url, out);
  print(compactPrediction(data, { saved: out, output: url }), options.output);
}

function normalizeModelType(type: string): ModelListType {
  const normalized = type.toLowerCase().replace(/_/g, "-");
  const aliases: Record<string, ModelListType> = {
    all: "all",
    chat: "chat",
    text: "chat",
    image: "image",
    images: "image",
    video: "video",
    videos: "video",
    embedding: "embedding",
    embeddings: "embedding",
    replicate: "replicate",
    tts: "text-to-speech",
    "text-to-speech": "text-to-speech",
    speech: "text-to-speech",
    stt: "speech-to-text",
    "speech-to-text": "speech-to-text",
    transcription: "speech-to-text",
    music: "music",
    audio: "audio",
    ocr: "ocr",
    "image-utility": "image-utility",
    "image-utilities": "image-utility",
    utility: "image-utility",
    "image-upscaling": "image-upscaling",
    upscaling: "image-upscaling",
    upscale: "image-upscaling",
  };
  const value = aliases[normalized];
  if (value) return value;
  throw new HcaiError(
    "Invalid model type.",
    2,
    "Use one of: all, chat, image, video, embedding, replicate, text-to-speech, speech-to-text, music, audio, ocr, image-utility, image-upscaling.",
  );
}

function isReplicateCategoryType(type: ModelListType): boolean {
  return !["all", "chat", "image", "video", "embedding", "replicate"].includes(type);
}

function categoryType(category: string): ModelListType | "replicate" {
  const normalized = category.toLowerCase();
  if (normalized === "text to speech") return "text-to-speech";
  if (normalized === "speech to text") return "speech-to-text";
  if (normalized === "music generation") return "music";
  if (normalized === "audio") return "audio";
  if (normalized === "ocr") return "ocr";
  if (normalized === "image utilities") return "image-utility";
  if (normalized === "image upscaling") return "image-upscaling";
  return "replicate";
}

function modelRow(model: HackClubModel, type: string, details?: boolean): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: model.id,
    type,
    context: model.context_length || "",
    modality: model.architecture?.modality || "",
  };
  if (details) {
    row.created = model.created ? new Date(model.created * 1000).toISOString().slice(0, 10) : "";
    row.target = model.alias_target?.slug || "";
    row.name = model.name || "";
    row.parameters = model.supported_parameters?.length || 0;
    row.description = model.description || "";
  }
  return row;
}

function buildInworldSpeechInput(text: string, flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {
    text,
    voice_id: flags.voice || "Ashley",
    audio_format: flags.format || "mp3",
  };
  maybeNumber(input, "temperature", flags.temperature);
  maybeNumber(input, "speaking_rate", flags.speed);
  maybeNumber(input, "sample_rate", flags.sampleRate);
  return input;
}

function buildMinimaxSpeechInput(text: string, flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {
    text,
    voice_id: flags.voice || "Deep_Voice_Man",
    emotion: flags.emotion || "auto",
    language_boost: flags.language || "English",
    english_normalization: true,
    audio_format: flags.format || "mp3",
    channel: flags.channel || "mono",
  };
  maybeNumber(input, "speed", flags.speed);
  maybeNumber(input, "volume", flags.volume);
  maybeNumber(input, "pitch", flags.pitch);
  maybeNumber(input, "sample_rate", flags.sampleRate);
  maybeNumber(input, "bitrate", flags.bitrate);
  if (flags.subtitles) input.subtitle_enable = true;
  return input;
}

function buildChatterboxInput(text: string, flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {
    prompt: text,
    voice: flags.voice || "William (Whispering)",
  };
  maybeNumber(input, "temperature", flags.temperature);
  maybeNumber(input, "exaggeration", flags.exaggeration);
  maybeNumber(input, "seed", flags.seed);
  if (flags.pitch) input.pitch = flags.pitch;
  return input;
}

function buildLyriaInput(prompt: string, flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt };
  if (flags.negativePrompt) input.negative_prompt = flags.negativePrompt;
  maybeNumber(input, "seed", flags.seed);
  return input;
}

async function buildMetaMusicGenInput(prompt: string, flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const input: Record<string, unknown> = { prompt };
  maybeNumber(input, "duration", flags.duration);
  maybeNumber(input, "seed", flags.seed);
  if (flags.format) input.output_format = flags.format;
  if (flags.inputAudio) input.input_audio = await resolveAudioInput(String(flags.inputAudio));
  if (flags.continuation) input.continuation = true;
  return input;
}

async function buildMinimaxMusicInput(prompt: string, flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const lyrics = await readText(flags.lyrics as string | undefined, flags.lyricsFile as string | undefined).catch(() => "");
  if (!lyrics.trim()) {
    throw new HcaiError("minimax/music-1.5 requires lyrics.", 2, "Pass --lyrics, --lyrics-file, or use the default model for prompt-only music.");
  }
  const input: Record<string, unknown> = {
    prompt,
    lyrics,
    audio_format: flags.format || "mp3",
  };
  maybeNumber(input, "sample_rate", flags.sampleRate);
  maybeNumber(input, "bitrate", flags.bitrate);
  return input;
}

async function runReplicateModel(model: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const options = getOptions();
  const [owner, name] = splitModelId(versionedReplicateModel(model));
  return requestJson<Record<string, unknown>>(options, {
    method: "POST",
    path: `/replicate/models/${owner}/${name}/predictions`,
    body,
    headers: { Prefer: "wait" },
  });
}

async function runLyria(
  options: GlobalOptions,
  model: string,
  prompt: string,
  flags: Record<string, unknown>,
): Promise<void> {
  if (flags.inputAudio || flags.continuation || (flags.format && flags.format !== "mp3")) {
    throw new HcaiError("Lyria chat output is MP3. For melody conditioning or other formats, use --model meta/musicgen.", 2);
  }
  const parts = [prompt];
  if (flags.negativePrompt) parts.push(`Avoid: ${flags.negativePrompt}`);
  if (flags.duration) parts.push(`Duration: ${flags.duration} seconds.`);
  if (flags.lyrics || flags.lyricsFile) {
    parts.push(`Lyrics:\n${await readText(flags.lyrics as string, flags.lyricsFile as string)}`);
  }
  const extra = await resolveJsonMaybe(flags.input as string | undefined, undefined) ?? {};
  if (typeof extra !== "object" || Array.isArray(extra)) throw new HcaiError("--input must be a JSON object.", 2);
  const body: Record<string, unknown> = {
    ...extra,
    model,
    messages: [{ role: "user", content: parts.join("\n") }],
    modalities: ["audio", "text"],
    stream: true,
  };
  maybeNumber(body, "seed", flags.seed);
  const response = await request(options, { method: "POST", path: "/chat/completions", body });
  // SSE events span network reads. Each audio delta is separately base64-padded.
  const events = (await response.text()).split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim()).filter(Boolean);
  if (events.pop() !== "[DONE]") throw new HcaiError("Incomplete music stream. No file saved.", 1);
  const chunks = events.map((line) => JSON.parse(line) as Record<string, unknown>);
  if (flags.raw) return print(chunks, options.output);
  const audio: Buffer[] = [];
  for (const chunk of chunks) {
    if (chunk.error || stringAt(chunk, "choices.0.finish_reason") === "error") {
      throw new HcaiError(stringAt(chunk, "error.message") || "Music generation failed.", 1);
    }
    const data = stringAt(chunk, "choices.0.delta.audio.data");
    if (data) audio.push(Buffer.from(data, "base64"));
  }
  if (!audio.length) throw new HcaiError("Music stream returned no audio.", 1);
  const out = String(flags.out || defaultOutputPath("music", "mp3"));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.concat(audio));
  print({ id: chunks[0]?.id, model, status: "succeeded", saved: out }, options.output);
}

function versionedReplicateModel(model: string): string {
  const versions: Record<string, string> = {
    "vaibhavs10/incredibly-fast-whisper": "3ab86df6c8f54c11309d4d1f930ac292bad43ace52d10c80d87eb258b3c9f79c",
    "nvidia/parakeet-rnnt-1.1b": "73ddbebaef172a47c8dfdd79381f110bfdc7691bcc7a4edde82f0a39e380ce50",
    "meta/musicgen": "671ac645ce5e552cc63a54a2bbff63fcf798043055d2dac5fc9e36a837eedcfb",
  };
  if (model.includes(":")) return model;
  return versions[model] ? `${model}:${versions[model]}` : model;
}

async function resolveAudioInput(value: string): Promise<string> {
  if (/^https?:\/\//i.test(value)) return value;
  const uploaded = await uploadReplicateFile(value);
  return uploaded.url;
}

async function uploadReplicateFile(path: string): Promise<{ url: string; id?: string }> {
  const options = getOptions();
  const form = new FormData();
  const bytes = readFileSync(path);
  form.append("content", new Blob([bytes]), basename(path));
  const response = await requestForm<Record<string, unknown>>(options, "/replicate/files", form);
  const url =
    stringAt(response, "url") ||
    stringAt(response, "urls.get") ||
    stringAt(response, "urls.download") ||
    stringAt(response, "urls.content");
  if (!url) {
    throw new HcaiError("File uploaded, but no URL was returned by Replicate.", 1, JSON.stringify(response, null, 2));
  }
  return { url, id: stringAt(response, "id") };
}

function extractDownloadableUrl(data: Record<string, unknown>): string | undefined {
  const output = data.output;
  if (typeof output === "string" && /^https?:\/\//i.test(output)) return output;
  if (Array.isArray(output)) {
    const found = output.find((item) => typeof item === "string" && /^https?:\/\//i.test(item));
    if (typeof found === "string") return found;
  }
  if (output && typeof output === "object") {
    const direct = stringAt(output as Record<string, unknown>, "url") || stringAt(output as Record<string, unknown>, "audio") || stringAt(output as Record<string, unknown>, "audio_url");
    if (direct && /^https?:\/\//i.test(direct)) return direct;
  }
  return undefined;
}

function compactPrediction(data: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: data.id,
    status: data.status,
    model: data.model,
    error: data.error,
    ...extra,
  };
}

function extractTranscript(data: Record<string, unknown>): string {
  const output = data.output;
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const object = output as Record<string, unknown>;
    for (const key of ["text", "transcription", "transcript", "segments"]) {
      const value = object[key];
      if (typeof value === "string") return value;
    }
    if (Array.isArray(object.chunks)) {
      return object.chunks
        .map((chunk) => (chunk && typeof chunk === "object" ? (chunk as Record<string, unknown>).text : ""))
        .filter(Boolean)
        .join(" ");
    }
  }
  return JSON.stringify(data, null, 2);
}

function defaultOutputPath(prefix: string, extension: string): string {
  return `${prefix}_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.${extension.replace(/^\./, "")}`;
}

function extensionFromUrl(url: string): string | undefined {
  try {
    const pathname = new URL(url).pathname;
    const ext = pathname.match(/\.([a-z0-9]+)$/i)?.[1];
    return ext?.toLowerCase();
  } catch {
    return undefined;
  }
}

function stringAt(object: Record<string, unknown>, path: string): string | undefined {
  let current: unknown = object;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

function splitModelId(model: string): [string, string] {
  const [owner, name] = model.split("/");
  if (!owner || !name) throw new HcaiError(`Invalid model ID: ${model}`, 2, "Expected owner/model.");
  return [owner, name];
}

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function maybeNumber(body: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new HcaiError(`${key} must be a number.`, 2);
  body[key] = number;
}

function extractAssistantText(data: Record<string, unknown>): string {
  const choices = data.choices as Array<{ message?: { content?: unknown } }> | undefined;
  const content = choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  return JSON.stringify(data, null, 2);
}

function extractImages(data: Record<string, unknown>): {
  content: string;
  images: Array<{ url: string }>;
} {
  const choices = data.choices as Array<{
    message?: {
      content?: unknown;
      images?: Array<{ image_url?: { url?: string } }>;
    };
  }> | undefined;
  const message = choices?.[0]?.message;
  const images =
    message?.images
      ?.map((image) => image.image_url?.url)
      .filter((url): url is string => Boolean(url))
      .map((url) => ({ url })) || [];
  return {
    content: typeof message?.content === "string" ? message.content : "",
    images,
  };
}

function saveExtractedImages(
  images: Array<{ url: string }>,
  options: { out?: string; outDir: string; outPrefix: string },
): string[] {
  const saved: string[] = [];
  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    if (!image?.url.startsWith("data:")) continue;
    const path =
      index === 0 && options.out
        ? options.out
        : join(
            options.outDir,
            `${options.outPrefix}_${String(index + 1).padStart(3, "0")}.${dataUrlExtension(image.url)}`,
          );
    writeBinaryDataUrl(image.url, path);
    saved.push(path);
  }
  return saved;
}

function extractResponsesText(data: Record<string, unknown>, includeReasoning = false): string {
  const output = data.output;
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const text = output
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        const object = item as Record<string, unknown>;
        // Reasoning-only models keep thinking in the output array even when the request
        // asked to exclude it, so drop those items unless the user wants them.
        if (!includeReasoning && object.type === "reasoning") return "";
        if (typeof object.text === "string") return object.text;
        if (Array.isArray(object.content)) {
          return object.content
            .map((part) => {
              if (!part || typeof part !== "object") return "";
              const record = part as Record<string, unknown>;
              if (!includeReasoning && record.type === "reasoning_text") return "";
              return record.text;
            })
            .filter(Boolean)
            .join("");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
    if (text) return text;
  }
  if (typeof data.output_text === "string") return data.output_text;
  return JSON.stringify(data, null, 2);
}

async function resolveOcrBody(flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const full = await resolveJsonMaybe(flags.body as string | undefined, flags.bodyFile as string | undefined);
  if (full && typeof full === "object" && !Array.isArray(full)) return full as Record<string, unknown>;

  const document =
    typeof flags.imageUrl === "string"
      ? { type: "image_url", image_url: flags.imageUrl }
      : typeof flags.documentUrl === "string"
        ? { type: "document_url", document_url: flags.documentUrl }
        : typeof flags.file === "string"
          ? localOcrDocument(flags.file)
          : typeof flags.fileId === "string"
            ? { type: "file", file_id: flags.fileId }
            : undefined;
  if (!document) {
    throw new HcaiError(
      "OCR requires a document source.",
      2,
      "Pass --image-url, --document-url, --file, --file-id, or --body with a full OCR request.",
    );
  }

  const body: Record<string, unknown> = {
    model: flags.model || "mistral-ocr-latest",
    document,
    table_format: flags.tableFormat || "markdown",
  };
  if (flags.includeImageBase64) body.include_image_base64 = true;
  if (typeof flags.pages === "string") {
    body.pages = flags.pages
      .split(",")
      .map((page) => Number(page.trim()))
      .filter((page) => Number.isFinite(page));
  }
  return body;
}

const DOCUMENT_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

/** Turn a local file into an OCR document. Images go as image_url, everything else as document_url. */
function localOcrDocument(path: string): Record<string, string> {
  const mime = DOCUMENT_MIME_TYPES[extname(path).toLowerCase()];
  if (!mime) {
    throw new HcaiError(`Unsupported OCR file type: ${path}`, 2, `Use one of: ${Object.keys(DOCUMENT_MIME_TYPES).join(", ")}.`);
  }
  const dataUri = `data:${mime};base64,${readFileSync(path).toString("base64")}`;
  return mime.startsWith("image/")
    ? { type: "image_url", image_url: dataUri }
    : { type: "document_url", document_url: dataUri };
}

async function resolveExaBody(endpoint: string, flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const full = await resolveJsonMaybe(flags.body as string | undefined, flags.bodyFile as string | undefined);
  if (full && typeof full === "object" && !Array.isArray(full)) return full as Record<string, unknown>;

  const body: Record<string, unknown> = {};
  if (flags.stream) body.stream = true;
  if (typeof flags.query === "string") {
    if (endpoint === "answer") body.query = flags.query;
    else body.query = flags.query;
  }
  if (typeof flags.url === "string" && endpoint === "findSimilar") body.url = flags.url;
  if (typeof flags.urls === "string" && endpoint === "contents") {
    body.urls = flags.urls.split(",").map((url) => url.trim()).filter(Boolean);
  }
  if (Object.keys(body).length === 0) {
    throw new HcaiError(
      `Exa ${endpoint} requires a request body.`,
      2,
      "Pass --body, --body-file, or shortcut flags like --query or --url.",
    );
  }
  return body;
}

async function streamResponsesResponse(response: Response, asJson: boolean, includeReasoning = false): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  const chunks: unknown[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const raw = line.slice(6).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        chunks.push(parsed);
        const isReasoningEvent = typeof parsed.type === "string" && parsed.type.includes("reasoning");
        if (!asJson && (includeReasoning || !isReasoningEvent)) {
          const delta =
            (typeof parsed.delta === "string" ? parsed.delta : undefined) ||
            (parsed.delta && typeof parsed.delta === "object"
              ? (parsed.delta as Record<string, unknown>).text
              : undefined);
          if (typeof delta === "string") process.stdout.write(delta);
        }
      } catch {
        // Ignore malformed event fragments.
      }
    }
  }
  if (asJson) process.stdout.write(`${JSON.stringify(chunks, null, 2)}\n`);
  else process.stdout.write("\n");
}

async function streamChatResponse(response: Response, asJson: boolean): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  const chunks: unknown[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const raw = line.slice(6).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        const parsed = JSON.parse(raw) as { choices?: Array<{ delta?: { content?: string } }> };
        chunks.push(parsed);
        const delta = parsed.choices?.[0]?.delta?.content;
        if (!asJson && delta) process.stdout.write(delta);
      } catch {
        // Ignore malformed event fragments.
      }
    }
  }
  if (asJson) process.stdout.write(`${JSON.stringify(chunks, null, 2)}\n`);
  else process.stdout.write("\n");
}

async function resolveReplicateBody(flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const full = await resolveJsonMaybe(flags.body as string | undefined, flags.bodyFile as string | undefined);
  if (full && typeof full === "object" && !Array.isArray(full)) return full as Record<string, unknown>;

  const input = await resolveJsonMaybe(flags.input as string | undefined, flags.inputFile as string | undefined);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HcaiError("Replicate input must be a JSON object.", 2, "Example: hcai replicate run resemble-ai/chatterbox-pro --input '{\"prompt\":\"hello\",\"voice\":\"William (Whispering)\"}'");
  }
  return { input };
}

async function resolveJevBody(stateParts: string[], flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  const full = await resolveJsonMaybe(flags.body as string | undefined, flags.bodyFile as string | undefined);
  if (full && typeof full === "object" && !Array.isArray(full)) return full as Record<string, unknown>;

  const questions: Record<string, unknown> = {};
  const extra = await resolveJsonMaybe(flags.questions as string | undefined, flags.questionsFile as string | undefined);
  if (extra !== undefined) {
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
      throw new HcaiError("--questions must be a JSON object keyed by question id.", 2);
    }
    Object.assign(questions, extra);
  }

  const yesNo = (flags.yesNo as string[] | undefined) || [];
  yesNo.forEach((question, index) => {
    questions[yesNo.length === 1 ? "yes_no" : `yes_no_${index + 1}`] = { type: "noul", instructions: question };
  });
  if (typeof flags.choice === "string") {
    const choices = splitList(flags.options);
    if (choices.length < 2) throw new HcaiError("--choice needs at least two --options.", 2, 'Example: --options "billing,technical,sales"');
    questions.choice = { type: "choice", instructions: flags.choice, criteria: Object.fromEntries(choices.map((c) => [c, null])) };
  }
  if (typeof flags.score === "string") {
    const levels = splitList(flags.levels);
    if (levels.length < 2 || levels.length > 10) throw new HcaiError("--score needs 2-10 --levels.", 2, 'Example: --levels "calm,annoyed,furious"');
    questions.score = { type: "score", instructions: flags.score, criteria: levels };
  }
  if (Object.keys(questions).length === 0) {
    throw new HcaiError("Jev needs at least one question.", 2, "Pass --yes-no, --choice with --options, --score with --levels, or --questions.");
  }

  const text = await readText(stateParts.join(" ") || undefined, flags.file as string | undefined);
  let state: unknown = text;
  if (flags.jsonState) {
    try {
      state = JSON.parse(text);
    } catch (error) {
      throw new HcaiError(`--json-state given but state is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
  }
  return { model: flags.model || "jev-latest", state, questions };
}

/** One line per answer: `id: yes 0.95`, `id: billing (88%)`, `id: 1.05 ~ Frustrated`. */
function formatJevAnswers(data: Record<string, unknown>): string {
  const answers = (data.answers || {}) as Record<string, Record<string, unknown>>;
  const lines = Object.entries(answers).map(([id, answer]) => {
    if (answer.type === "noul") {
      const p = Number(answer.noul);
      return `${id}: ${p >= 0.5 ? "yes" : "no"} (${p.toFixed(2)})`;
    }
    if (answer.type === "choice") {
      const probs = (answer.probabilities || {}) as Record<string, number>;
      const pct = Math.round((probs[String(answer.choice)] ?? 0) * 100);
      return `${id}: ${String(answer.choice)} (${pct}%)`;
    }
    if (answer.type === "score") {
      const score = Number(answer.score);
      const legend = (answer.legend || {}) as Record<string, string>;
      return `${id}: ${score.toFixed(2)} ~ ${legend[String(Math.round(score))] ?? ""}`.trimEnd();
    }
    return `${id}: ${JSON.stringify(answer)}`;
  });
  return lines.join("\n");
}

function splitList(value: unknown): string[] {
  return typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

async function resolveJsonMaybe(json?: string, file?: string): Promise<unknown | undefined> {
  if (!json && !file) return undefined;
  const text = file ? await readText(undefined, file) : json || "";
  try {
    return JSON.parse(text);
  } catch (error) {
    const label = file ? basename(file) : "inline JSON";
    throw new HcaiError(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}
