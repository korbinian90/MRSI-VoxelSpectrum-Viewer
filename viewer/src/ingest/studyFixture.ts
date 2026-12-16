// Synthetic classified studies for tests.

import type { ClassifiedFile, ClassifiedStudy, FileCategory } from "./classify";

/** A study with nothing in it; `over` replaces any field. */
export function testStudy(over: Partial<ClassifiedStudy> = {}): ClassifiedStudy {
  return {
    anatomicals: new Map(),
    maps: new Map(),
    spectra: new Map(),
    b0Reference: [],
    gridSidecars: new Map(),
    niftiMrs: new Map(),
    lcmodelCoords: [],
    lcmodelTables: [],
    lcmodelArchives: [],
    lcmodelParams: null,
    gridTemplates: [],
    metaJson: null,
    waterScaling: null,
    ignored: 0,
    unshown: [],
    unreadable: [],
    ...over,
  };
}

/** A classified file of `category`. */
export const classified = (file: File, category: FileCategory): ClassifiedFile => ({ file, category });
