// Outward names of the pipeline's components. The provenance panel shows the
// outward name first and the internal one the records use in parentheses. The
// fitters are not listed here: their names are outward once a record is read
// (FITTERS in ingest/variants.ts).

import type { ProcessingStep } from "../ingest/provenance";

/** Internal token -> outward name. */
export const OUTWARD_NAMES: Record<string, string> = {
  MUSICAL: "iMUSICAL",
};

/** NIfTI-MRS Method -> outward name of the component that performs it. */
export const OUTWARD_METHODS: Record<string, string> = {
  "Coil combination": "iMUSICAL",
  "B0 correction": "iMUSICAL",
  "Water and lipid removal": "WALRUS",
};

/** "MUSICAL" -> "iMUSICAL (MUSICAL)"; anything unknown passes through. */
export function outwardName(internal: string): string {
  const outward = OUTWARD_NAMES[internal];
  return outward ? `${outward} (${internal})` : internal;
}

const TOKEN_RE = new RegExp(`\\b(${Object.keys(OUTWARD_NAMES).join("|")})\\b`, "g");

/** Replace every internal token in a free-text detail by its outward form. */
export function outwardText(text: string): string {
  return text.replace(TOKEN_RE, (t) => outwardName(t));
}

export interface StepDisplay {
  method: string;
  program?: string;
  details?: string;
}

/** A step as the panel shows it: the outward name of the component leads the
 *  details, and internal tokens inside the details get their outward form. */
export function stepDisplay(s: ProcessingStep): StepDisplay {
  const program = [s.program, s.version].filter(Boolean).join(" ") || undefined;
  const component = OUTWARD_METHODS[s.method];
  let details = s.details;
  if (component) {
    details = details && !details.includes(component) ? `${component}: ${details}` : (details ?? component);
  } else if (details) {
    details = outwardText(details);
  }
  return { method: s.method, program, details };
}
