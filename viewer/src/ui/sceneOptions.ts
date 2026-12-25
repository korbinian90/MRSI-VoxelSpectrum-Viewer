// The NiiVue options every view starts with and nothing changes per volume.

export const SCENE_OPTIONS = {
  backgroundColor: [0.06, 0.06, 0.06, 1] as [number, number, number, number],
  crosshairColor: [1, 0, 0, 1] as [number, number, number, number],
  // In canvas pixels, whatever the field of view.
  crosshairWidth: 1,
  is3DCrosshairVisible: true,
  // A file dropped on the canvas is the parent's to handle (an ROI mask).
  isDragDropEnabled: false,
  // H/J/K/L and Ctrl+U/D move the crosshair or turn the render, A and C set clip planes.
  isKeyboardShortcutEnabled: true,
  // The spectrum has its own panel: no graph of NiiVue's for an MRSI volume shown.
  isGraphVisible: false,
};
