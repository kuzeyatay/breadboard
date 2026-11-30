// Trigonometry and exponentials for view programs.
//
// The upstream kit has @Sqrt and @Pow but no sine, cosine or exponential, so a
// view of anything in physics (a wave, an orbit, a ray, a capacitor charging)
// had to fake its curves: an electron's circular path came out as a ring of
// dots with a gap. With these, a view states the real formula.
//
// The functions are defined once here, with their JSON schema for the program
// validator (the generated library schema is not edited by hand) and their
// signatures for the view prompt.
import { defineFunction } from "@openuidev/lang-core";
import type { LibraryJSONSchema } from "@openuidev/lang-core";
import { z } from "zod/v4";

const one = (name: string, description: string, fn: (x: number) => number) => defineFunction({
  name,
  description,
  params: z.object({ x: z.number() }),
  returns: z.number().nullable(),
  fn: ({ x }) => {
    const value = fn(x);
    return Number.isFinite(value) ? value : null;
  },
});

export const mathFunctions = [
  one("Sin", "Sine of an angle in radians", Math.sin),
  one("Cos", "Cosine of an angle in radians", Math.cos),
  one("Tan", "Tangent of an angle in radians; null where it is undefined", Math.tan),
  one("Asin", "Angle in radians whose sine is x; null outside −1 to 1", Math.asin),
  one("Acos", "Angle in radians whose cosine is x; null outside −1 to 1", Math.acos),
  one("Exp", "e to the power x", Math.exp),
  one("Ln", "Natural logarithm; null for zero or a negative number", Math.log),
  one("Rad", "Degrees to radians", (x) => (x * Math.PI) / 180),
  one("Deg", "Radians to degrees", (x) => (x * 180) / Math.PI),
  defineFunction({
    name: "Atan2",
    description: "Angle in radians of the point (x, y), from −π to π",
    params: z.object({ y: z.number(), x: z.number() }),
    returns: z.number().nullable(),
    fn: ({ y, x }) => Math.atan2(y, x),
  }),
];

const numberParam = { type: "number" } as const;
const MATH_SCHEMA = Object.fromEntries(mathFunctions.map((definition) => [definition.name, {
  description: definition.description,
  params: {
    type: "object",
    properties: definition.name === "Atan2" ? { y: numberParam, x: numberParam } : { x: numberParam },
    required: definition.name === "Atan2" ? ["y", "x"] : ["x"],
    additionalProperties: false,
  },
  returns: { type: ["number", "null"] },
}]));

/** The library schema with the math functions added. */
export function withMathSchema(schema: LibraryJSONSchema): LibraryJSONSchema {
  const base = schema as unknown as { functions?: Record<string, unknown> };
  return { ...base, functions: { ...(base.functions ?? {}), ...MATH_SCHEMA } } as unknown as LibraryJSONSchema;
}

/** How a view is told about them, in the generated prompt's own signature style. */
export const MATH_PROMPT = `### Math — trigonometry and exponentials
@Sin(x: number), @Cos(x: number), @Tan(x: number) → number — x in radians. @Rad(degrees) converts, so the sine of a 45° slider is @Sin(@Rad($angle)).
@Asin(x: number), @Acos(x: number), @Atan2(y: number, x: number) → number — angles in radians; @Deg(radians) converts back for display.
@Exp(x: number) → number — e to the power x: a capacitor charging is $V * (1 - @Exp(-t / tau)).
@Ln(x: number) → number — natural logarithm.
π is 3.14159265. Use these for every wave, rotation, ray angle, decay and growth; never approximate a sine or an exponential with a polynomial or a table of numbers.`;
