import { z } from "zod";
import { DECISIONS_MODEL } from "../ai-models.ts";
import { parseImageDataUrl } from "../image-data-url.ts";
import { ApiError } from "../hermes/route-core.ts";

const text = z.string().trim().min(1).max(100_000);
const name = z.string().trim().min(1).max(128);
const scalar = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
const description = z.string().max(4096).optional();
const option = z
  .union([z.object({ value: scalar, description }).strict(), scalar])
  .transform((item) =>
    typeof item === "object" && item !== null ? item : { value: item, description: undefined },
  );
const options = z.array(option).min(1).max(100);
const levels = z
  .array(z.union([z.object({ label: text, description }).strict(), text]))
  .min(2)
  .max(100)
  .transform((items) => items.map((item) => (typeof item === "string" ? { label: item } : item)));
const image = z
  .string()
  .max(12 * 1024 * 1024)
  .refine((value) => {
    const data = parseImageDataUrl(value);
    return !!data && data.payload.length % 4 === 0 && !/\s|=.{2,}|=[^=]/.test(data.payload);
  }, "Expected a base64 image data URL.");
const images = z.array(image).max(12);
const base = {
  name: name.optional(),
  instructions: text.optional(),
  question: text.optional(),
  images: images.optional(),
};
export const questionSchema = z
  .discriminatedUnion("type", [
    z.object({ ...base, type: z.literal("predicate") }).strict(),
    z
      .object({
        ...base,
        type: z.literal("choice"),
        options: options.optional(),
        choices: options.optional(),
      })
      .strict(),
    z
      .object({ ...base, type: z.literal("score"), levels: levels.optional(), options: options.optional() })
      .strict(),
  ])
  .superRefine((item, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!!item.instructions === !!item.question) bad("Supply one question or instructions string.");
    if (item.type === "predicate") return;
    if (item.type === "choice" && !!item.options === !!item.choices) bad("Supply choices or options.");
    if (item.type === "score" && !!item.options === !!item.levels) bad("Supply levels or numeric options.");
    if (
      item.type === "score" &&
      item.options &&
      (item.options.length < 2 || item.options.some((row) => typeof row.value !== "number"))
    ) {
      bad("A numeric score needs at least two numeric options.");
    }
    const values =
      item.options?.map((o) => o.value) ??
      (item.type === "choice" ? item.choices?.map((o) => o.value) : item.levels?.map((o) => o.label));
    if (values && new Set(values).size !== values.length) bad("Values must be distinct.");
  });

const questions = z.array(questionSchema).min(1).max(12);
const contextSchema = z
  .object({
    model: z.enum([DECISIONS_MODEL, "decisions-v1"]).optional(),
    evidence: z.string().max(100_000).optional(),
    images: images.optional(),
    input: z
      .union([
        z.string().max(100_000),
        z
          .array(
            z.discriminatedUnion("type", [
              z.object({ type: z.literal("input_text"), text }).strict(),
              z.object({ type: z.literal("input_image"), image_url: image }).strict(),
              z.object({ type: z.literal("input_json"), json: z.json() }).strict(),
            ]),
          )
          .max(32),
        z.record(z.string(), z.json()),
      ])
      .optional(),
  })
  .strict();

export type Question = z.output<typeof questionSchema>;
export type Evidence = { text: string; images: string[] };
export type DecisionTask = { questions: Question[]; evidence: Evidence };
export type Value = z.output<typeof scalar>;
export type DecisionAnswer = { name: string } & (
  | { type: "refusal" }
  | { type: "predicate"; probability: number }
  | {
      type: "choice";
      choice: Value;
      confidence: number;
      probabilities: { value: Value; probability: number }[];
    }
  | {
      type: "score";
      score: number;
      confidence: number;
      probabilities: { value: number; label: string; probability: number }[];
    }
);

export function invalid(message: string): never {
  throw new ApiError(400, "invalid_decision", message);
}

export function parseDecisionTask(body: Record<string, unknown>): DecisionTask {
  const { model, input, evidence, images, questions: batch, ...single } = body;
  if (batch !== undefined && Object.keys(single).length)
    invalid("Use either a single question or a questions array.");
  const parsed = questions.safeParse(batch === undefined ? [single] : batch);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid("Invalid decision question " + (Number(issue.path[0] ?? 0) + 1) + ". " + issue.message);
  }
  const names = parsed.data.map((q, i) => q.name ?? "question_" + (i + 1));
  if (new Set(names).size !== names.length) invalid("Question names must be distinct.");
  const task = { questions: parsed.data, evidence: parseEvidence({ model, input, evidence, images }) };
  checkSize(task.evidence, task.questions);
  return task;
}

export function checkSize(evidence: Evidence, items: Question[] = []) {
  if (
    evidence.text.length > 100_000 ||
    evidence.images.length > 12 ||
    items.some((q) => evidence.images.length + (q.images?.length ?? 0) > 12)
  ) {
    invalid("Use at most 100,000 characters of evidence and 12 images per question.");
  }
}

export function parsePlainRequest(body: Record<string, unknown>) {
  const { question, ...rest } = body;
  const parsed = text.safeParse(question);
  if (!parsed.success) invalid("Supply a nonempty question up to 100,000 characters.");
  if ("options" in rest || "choices" in rest || "levels" in rest)
    invalid("For explicit choices or scores, specify the question type.");
  return { request: parsed.data, shared: parseEvidence(rest) };
}

export function parseEvidence(body: Record<string, unknown>): Evidence {
  const shared = contextSchema.safeParse(body);
  if (!shared.success) invalid("Invalid evidence. Use text, JSON or inline image data.");
  const parts: string[] = [];
  const pictures: string[] = [];
  const data = shared.data;
  if (Array.isArray(data.input)) {
    for (const part of data.input) {
      if (part.type === "input_image") pictures.push(part.image_url);
      else parts.push(part.type === "input_text" ? part.text : JSON.stringify(part.json));
    }
  } else if (data.input !== undefined) {
    parts.push(typeof data.input === "string" ? data.input : JSON.stringify(data.input));
  }
  if (data.evidence) parts.push(data.evidence);
  pictures.push(...(data.images ?? []));
  const result = { text: parts.join("\n\n"), images: pictures };
  checkSize(result);
  return result;
}
