/**
 * Inline Tabler Icons (https://tabler.io/icons, MIT) imported as raw SVG
 * strings via Vite's `?raw` suffix. Only the icons actually used are bundled;
 * each SVG uses `stroke="currentColor"` so it inherits the button's text
 * colour, keeping hover/active styling working unchanged.
 */

import rotateIcon from "@tabler/icons/outline/rotate.svg?raw";
import arrowBarToDownIcon from "@tabler/icons/outline/arrow-bar-to-down.svg?raw";
import arrowBarToUpIcon from "@tabler/icons/outline/arrow-bar-to-up.svg?raw";
import arrowBarToLeftIcon from "@tabler/icons/outline/arrow-bar-to-left.svg?raw";
import arrowBarToRightIcon from "@tabler/icons/outline/arrow-bar-to-right.svg?raw";
import viewFrontIcon from "./icons/view-up.svg?raw";
import viewBackIcon from "./icons/view-back.svg?raw";
import perspectiveIcon from "@tabler/icons/outline/perspective.svg?raw";
import cubeIcon from "@tabler/icons/outline/cube.svg?raw";
import dimensionsIcon from "@tabler/icons/outline/dimensions.svg?raw";
import typographyIcon from "@tabler/icons/outline/typography.svg?raw";
import chevronDownIcon from "@tabler/icons/outline/chevron-down.svg?raw";
import chevronUpIcon from "@tabler/icons/outline/chevron-up.svg?raw";
import alertTriangleIcon from "@tabler/icons/outline/alert-triangle.svg?raw";
import banIcon from "@tabler/icons/outline/ban.svg?raw";
import arrowBackUpIcon from "@tabler/icons/outline/arrow-back-up.svg?raw";

/** Arrow going back — reverts a single customizer field to its baseline
 *  (selected preset or default) value. */
export { arrowBackUpIcon };

/** Warning triangle — marks warning lines in the output log and the
 *  warning count badge on the Output pane toggle. */
export { alertTriangleIcon };

/** Prohibition sign — marks the error count badge on the Output pane
 *  toggle. */
export { banIcon };

/** Chevron pointing down — shown on the customizer toggle while collapsed. */
export { chevronDownIcon };

/** Chevron pointing up — shown on the customizer toggle while expanded. */
export { chevronUpIcon };

/** SVG for each viewer-footer button, keyed by its data-view /
 *  data-projection / data-panel attribute. */
export const viewerFooterIcons: Record<string, string> = {
  reset: rotateIcon,
  top: arrowBarToDownIcon,
  bottom: arrowBarToUpIcon,
  left: arrowBarToRightIcon,
  right: arrowBarToLeftIcon,
  front: viewFrontIcon,
  back: viewBackIcon,
  perspective: perspectiveIcon,
  isometric: cubeIcon,
  dimensions: dimensionsIcon,
  "grid-labels": typographyIcon,
};

/** Typography glyph — marks fetched font downloads in the Files panel. */
export const fontIcon = typographyIcon;
