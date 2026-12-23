// The provenance record of what the spectrum panel shows, gathered from a
// study's files: the NIfTI-MRS companion or DICOM header of the Spectra
// series, the study meta.json and the series names, and for a concentration map
// on display the run's water_scaling.json.

import { firstDicomFile, type ClassifiedStudy } from "./classify";
import { readNiftiMrsHeader } from "./niftiMrs";
import { buildProvenance, type ProvenanceRecord, type SeriesHistoryInput } from "./provenance";
import { cachedDicomProvenance } from "./provenanceDicom";
import { readJson } from "./spectralMeta";
import { concentrationProvenance, concentrationUnit, parseWaterScaling } from "./waterScaling";
import {
  fitterOf,
  fullSpectrumKey,
  isMeasuredMap,
  stripDicomTwin,
  variantOf,
  type Fitter,
  type Variant,
} from "./variants";

/** Provenance of a variant's Spectra series, from its NIfTI-MRS
 *  companion or DICOM header, the study meta.json and the series names, plus
 *  the step record of each series on display. */
export async function studyProvenance(
  g: ClassifiedStudy,
  v: Variant,
  f: Fitter | null,
  shown: { role: string; name: string }[],
): Promise<ProvenanceRecord> {
  const key = fullSpectrumKey(g.spectra, v, f);
  const seriesName = g.spectra.has(key) ? key : [...g.spectra.keys()][0];
  const first = (seriesName ? g.spectra.get(seriesName)?.[0]?.file : null) ?? null;
  const isNifti = (file: File) => file.name.endsWith(".nii") || file.name.endsWith(".nii.gz");
  const specDicom = first && !isNifti(first) ? first : null;
  // Only names of this variant and fitter describe what is shown.
  const ours = (key: string) => {
    const n = stripDicomTwin(key);
    return variantOf(n) === v && (!f || (fitterOf(n) ?? f) === f);
  };
  // A map keeps ImageComments as the pipeline set it; on a spectra series
  // the scanner reconstruction writes its own string there.
  const mapDicom = firstDicomFile(g.maps, [...g.maps.keys()].filter(ours));
  const mrs = seriesName ? g.niftiMrs.get(seriesName)?.[0]?.file : undefined;
  const shownFile = (name: string) => g.spectra.get(name)?.[0]?.file ?? g.maps.get(name)?.[0]?.file ?? null;
  const concMap = shown.find((s) => s.role === "map")?.name ?? "";
  const [niftiMrs, metaJson, waterScaling, fromSpec, fromMap, shownDicom] = await Promise.all([
    mrs ? readNiftiMrsHeader(mrs) : null,
    g.metaJson ? readJson(g.metaJson.file) : null,
    g.waterScaling && concentrationUnit(concMap) ? readJson(g.waterScaling.file) : null,
    cachedDicomProvenance(specDicom),
    cachedDicomProvenance(mapDicom),
    Promise.all(shown.map((s) => cachedDicomProvenance(shownFile(s.name)))),
  ]);
  const dicom = fromSpec
    ? {
        ...fromSpec,
        imageComments: fromMap?.imageComments ?? fromSpec.imageComments,
        // A map went through the fit; the full Spectra series never does.
        processingHistory: fromMap?.processingHistory ?? fromSpec.processingHistory,
        pipelineImageComments: fromSpec.pipelineImageComments ?? fromMap?.pipelineImageComments,
      }
    : fromMap;
  const series: SeriesHistoryInput[] = shown.map((s, i) => ({
    ...s,
    history: shownDicom[i]?.processingHistory,
  }));
  const concentration = concentrationProvenance(concMap, parseWaterScaling(waterScaling)) ?? undefined;
  const listed = [...g.spectra, ...g.maps].flatMap(([name, files]) =>
    ours(name) && !isMeasuredMap(name) && files[0].output ? [files[0]] : [],
  );
  const runRecord = listed[0]?.runRecord;
  // By folder: the page's state wraps these objects, so two references to one differ.
  const outputs = listed.flatMap((cf) => (cf.runDir === listed[0].runDir && cf.output ? [cf.output] : []));
  const record = buildProvenance({
    run: runRecord && { record: runRecord, outputs },
    niftiMrs,
    metaJson,
    dicom,
    names: [...g.spectra.keys(), ...g.maps.keys()].filter(ours),
    variant: v,
    series,
  });
  return concentration ? { ...record, concentration } : record;
}
