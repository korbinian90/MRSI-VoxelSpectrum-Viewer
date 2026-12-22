import { describe, it, expect } from "vitest";
import { outwardName, outwardText, stepDisplay } from "./outwardNames";

describe("outwardName", () => {
  it("puts the outward name first and the internal one in parentheses", () => {
    expect(outwardName("MUSICAL")).toBe("iMUSICAL (MUSICAL)");
  });

  it("passes unknown names through unchanged", () => {
    expect(outwardName("lcmodel")).toBe("lcmodel");
    expect(outwardName("none")).toBe("none");
  });
});

describe("outwardText", () => {
  it("replaces whole tokens inside a detail string", () => {
    expect(outwardText("MUSICAL, 8 channels")).toBe("iMUSICAL (MUSICAL), 8 channels");
  });

  it("leaves an outward name and unrelated words alone", () => {
    expect(outwardText("iMUSICAL already")).toBe("iMUSICAL already");
    expect(outwardText("other_fit")).toBe("other_fit");
  });
});

describe("stepDisplay", () => {
  it("leads the details of a mapped method with the component's outward name", () => {
    expect(
      stepDisplay({
        method: "Coil combination",
        program: "deepMRSI",
        version: "0.1",
        details: "MUSICAL (mrs_utils.coil_combine)",
      }),
    ).toEqual({
      method: "Coil combination",
      program: "deepMRSI 0.1",
      details: "iMUSICAL: MUSICAL (mrs_utils.coil_combine)",
    });
    expect(stepDisplay({ method: "B0 correction" }).details).toBe("iMUSICAL");
  });

  it("does not repeat an outward name the details already carry", () => {
    expect(stepDisplay({ method: "Water and lipid removal", details: "WALRUS model 7T_Final" }).details).toBe(
      "WALRUS model 7T_Final",
    );
    expect(stepDisplay({ method: "Water and lipid removal" }).details).toBe("WALRUS");
  });

  it("maps tokens inside the details of other methods", () => {
    expect(stepDisplay({ method: "Spectral fitting", details: "MUSICAL phases, 7T basis set" })).toEqual({
      method: "Spectral fitting",
      program: undefined,
      details: "iMUSICAL (MUSICAL) phases, 7T basis set",
    });
    expect(stepDisplay({ method: "ICE", details: "scanner reconstruction" }).details).toBe("scanner reconstruction");
  });
});
