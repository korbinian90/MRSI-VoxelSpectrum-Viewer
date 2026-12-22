import { describe, it, expect } from "vitest";
import type { FileCategory } from "./classify";
import { ascii, bytes, el, elLong, fileFromBytes, part10 } from "./dicomFixture";
import { classified, testStudy } from "./studyFixture";
import { studyProvenance } from "./studyProvenance";

const nifti = (name: string, category: FileCategory) => [classified(new File([], `${name}.nii.gz`), category)] as const;

/** A DICOM carrying only ImageComments. */
function dicom(name: string, comments: string): File {
  const dataset = bytes(
    el(0x0008, 0x0016, "UI", ascii("1.2.840.10008.5.1.4.1.1.4.2\0")),
    el(0x0020, 0x4000, "LT", ascii(comments)),
    elLong(0x5600, 0x0020, "OF", new Array(16).fill(0)),
  );
  return fileFromBytes(`${name}.dcm`, part10(dataset));
}

describe("studyProvenance", () => {
  describe("of a concentration map", () => {
    const maps = new Map([
      ["NAA_mM_walrus", [...nifti("NAA_mM_walrus", "map-nifti")]],
      ["NAA_walrus", [...nifti("NAA_walrus", "map-nifti")]],
    ]);
    const json = (body: string) => classified(new File([body], "water_scaling.json"), "water-scaling");
    const shown = (name: string) => [{ role: "map", name }];

    it("takes the scaling from water_scaling.json", async () => {
      const body = JSON.stringify({
        unit: "i.u. definition",
        correction: { unit: "mmol/kg tissue water (molal)", method: "recorded method", formula: "c = f * S" },
      });
      const g = testStudy({ maps, waterScaling: json(body) });
      const rec = await studyProvenance(g, "walrus", null, shown("NAA_mM_walrus"));
      expect(rec.concentration).toEqual({
        map: "NAA_mM_walrus",
        unit: "mmol/kg tissue water (molal)",
        method: "recorded method",
        formula: "c = f * S",
        recorded: true,
      });
    });

    it("says what the map is without the record, or with an unreadable one", async () => {
      for (const waterScaling of [null, json("{ not json")]) {
        const rec = await studyProvenance(testStudy({ maps, waterScaling }), "walrus", null, shown("NAA_mM_walrus"));
        expect(rec.concentration?.recorded).toBe(false);
        expect(rec.concentration?.method).toMatch(/relaxation and tissue-water corrected/);
      }
    });

    it("adds nothing for any other map", async () => {
      const g = testStudy({ maps, waterScaling: json("{}") });
      expect((await studyProvenance(g, "walrus", null, shown("NAA_walrus"))).concentration).toBeUndefined();
    });
  });

  it("takes the suppression from meta.json before the series names", async () => {
    const meta = { settings: { walrus: true, walrus_model: "v2" }, SoftwareVersions: "1.4" };
    const g = testStudy({
      spectra: new Map([
        ["Spectra_walrus", [...nifti("Spectra_walrus", "spectra-nifti")]],
        ["Spectra", [...nifti("Spectra", "spectra-nifti")]],
      ]),
      metaJson: classified(new File([JSON.stringify(meta)], "meta.json"), "meta-json"),
    });
    const rec = await studyProvenance(g, "walrus", null, []);
    expect(rec.source).toBe("meta.json");
    expect(rec.flags.waterLipidRemoval).toBe("WALRUS model v2");
    expect(rec.flags.pipelineVersion).toBe("1.4");
  });

  it("reads only the names of the variant and fitter shown", async () => {
    const g = testStudy({
      spectra: new Map([
        ["Spectra_L2", [...nifti("Spectra_L2", "spectra-nifti")]],
        ["Spectra_walrus", [...nifti("Spectra_walrus", "spectra-nifti")]],
      ]),
      maps: new Map([
        ["NAA_walrus_spreg", [...nifti("NAA_walrus_spreg", "map-nifti")]],
        ["NAA_L2_phive", [...nifti("NAA_L2_phive", "map-nifti")]],
        ["NAA_L2_spreg", [...nifti("NAA_L2_spreg", "map-nifti")]],
      ]),
    });
    const rec = await studyProvenance(g, "L2", "phive", []);
    expect(rec.source).toBe("name");
    expect(rec.flags.waterLipidRemoval).toBe("L2");
    expect(rec.flags.fitter).toBe("PHIVE");
  });

  it("takes the pipeline version from a map of the variant, not the scanner's spectra comment", async () => {
    const g = testStudy({
      spectra: new Map([
        ["Spectra_walrus", [classified(dicom("spectra", "scanner reconstruction"), "spectroscopy-dicom")]],
      ]),
      maps: new Map([
        ["NAA_L2", [classified(dicom("naa_l2", "pipeline | Deep-CRT-MRSI-9.9"), "map-dicom")]],
        ["NAA_walrus", [classified(dicom("naa_walrus", "pipeline | Deep-CRT-MRSI-1.2"), "map-dicom")]],
      ]),
    });
    const rec = await studyProvenance(g, "walrus", null, []);
    expect(rec.source).toBe("dicom");
    expect(rec.flags.pipelineVersion).toBe("Deep-CRT-MRSI 1.2");
  });

  it("falls back to the first spectra series when the variant has none", async () => {
    const meta = { settings: { b0_corrected: true } };
    const g = testStudy({
      spectra: new Map([["Spectra_L2", [...nifti("Spectra_L2", "spectra-nifti")]]]),
      metaJson: classified(new File([JSON.stringify(meta)], "meta.json"), "meta-json"),
    });
    const rec = await studyProvenance(g, "walrus", null, []);
    expect(rec.flags.b0Corrected).toBe(true);
  });

  it("ignores a meta.json that does not parse", async () => {
    const g = testStudy({
      spectra: new Map([["Spectra", [...nifti("Spectra", "spectra-nifti")]]]),
      metaJson: classified(new File(["{not json"], "meta.json"), "meta-json"),
    });
    const rec = await studyProvenance(g, "raw", null, []);
    expect(rec.source).toBe("name");
    expect(rec.flags.waterLipidRemoval).toBe("none");
  });
});
