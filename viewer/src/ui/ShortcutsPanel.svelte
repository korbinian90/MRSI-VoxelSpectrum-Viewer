<script lang="ts">
  // The mouse and keyboard shortcuts of the image view.
  let { onclose }: { onclose: () => void } = $props();
</script>

<div class="shortcuts" role="note">
  <div class="sc-head">
    <span>Shortcuts</span>
    <button type="button" class="sc-close" onclick={onclose} aria-label="Close shortcuts"> × </button>
  </div>
  <table>
    <tbody>
      <tr><th colspan="2">Mouse</th></tr>
      <tr><td>Scroll wheel</td><td>move through slices</td></tr>
      <tr><td>Left-click</td><td>set voxel (updates spectrum)</td></tr>
      <tr><td>Left-drag</td><td>move the crosshair</td></tr>
      <tr><td>Right-drag</td><td>brightness / contrast</td></tr>
      <tr><td>Drop a NIfTI file</td><td>use it as the ROI mask</td></tr>
      <tr><th colspan="2">Keyboard (hover the image first)</th></tr>
      <tr><td><kbd>H</kbd> / <kbd>L</kbd></td><td>crosshair left / right</td></tr>
      <tr><td><kbd>J</kbd> / <kbd>K</kbd></td><td>crosshair down / up</td></tr>
      <tr><th colspan="2">Keyboard (anywhere)</th></tr>
      <tr><td><kbd>1</kbd> / <kbd>2</kbd> / <kbd>3</kbd></td><td>axial / sagittal / coronal view</td></tr>
      <tr><td><kbd>4</kbd></td><td>render view</td></tr>
      <tr><td><kbd>5</kbd></td><td>multiplanar + render view</td></tr>
      <tr><td><kbd>6</kbd></td><td>multiplanar view</td></tr>
      <tr><td><kbd>V</kbd></td><td>next view</td></tr>
      <tr><td><kbd>D</kbd></td><td>developer mode: show / hide the controls for checking a pipeline</td></tr>
      <tr><td><kbd>M</kbd></td><td>next frame: image axes, MRSI axes, MRSI unrotated (developer mode)</td></tr>
      <tr><td><kbd>R</kbd></td><td>radiological / neurological convention</td></tr>
      <tr>
        <td><kbd>X</kbd> / <kbd>Y</kbd> / <kbd>Z</kbd></td><td>
          map profile along that spectra grid axis; the same key again hides it (developer mode)
        </td>
      </tr>
      <tr><td><kbd>O</kbd></td><td>ROI mean spectrum / crosshair voxel spectrum (with an ROI loaded)</td></tr>
      <tr><td><kbd>B</kbd></td><td>colour bar of the map on screen</td></tr>
      <tr><td><kbd>Q</kbd></td><td>quality table and thresholds of the picked voxel</td></tr>
      <tr><td><kbd>I</kbd></td><td>a drag on the spectrum zooms / chooses the band (From spectra)</td></tr>
      <tr>
        <td><kbd>S</kbd></td><td>
          compare the map with a second source side by side, or back to one view (developer mode)
        </td>
      </tr>
    </tbody>
  </table>
</div>

<style>
  .shortcuts {
    position: absolute;
    top: 0.6rem;
    right: 0.6rem;
    z-index: 5;
    background: rgba(20, 20, 24, 0.92);
    border: 1px solid #3a3a44;
    border-radius: 6px;
    padding: 0.5rem 0.6rem;
    font-size: 0.74rem;
    color: #cfcfd6;
    max-width: 17rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
  }
  .shortcuts .sc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    font-size: 0.72rem;
    color: #fff;
    margin-bottom: 0.35rem;
  }
  .shortcuts .sc-close {
    background: none;
    border: none;
    color: #aaa;
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
    padding: 0 0.2rem;
  }
  .shortcuts .sc-close:hover {
    color: #fff;
  }
  .shortcuts table {
    border-collapse: collapse;
    width: 100%;
  }
  .shortcuts th {
    text-align: left;
    color: #8ab4f8;
    font-size: 0.68rem;
    padding: 0.3rem 0 0.1rem;
    font-weight: 600;
  }
  .shortcuts td {
    padding: 0.08rem 0.5rem 0.08rem 0;
    vertical-align: top;
  }
  .shortcuts td:first-child {
    white-space: nowrap;
    color: #fff;
  }
  .shortcuts kbd {
    background: #2a2a32;
    border: 1px solid #44444f;
    border-radius: 3px;
    padding: 0 0.3rem;
    font-family: inherit;
    font-size: 0.7rem;
  }
</style>
