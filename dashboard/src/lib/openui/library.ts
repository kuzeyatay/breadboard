// Breadboard's OpenUI component library: @openuidev/intelligent-ui-library
// plus the open-intelligent-ui demo's photo, map and clipboard pieces (MIT,
// see LICENSE.open-intelligent-ui). A program can use only what is listed here.
import { library as intelligentUiLibrary } from "@openuidev/intelligent-ui-library";
import { actions } from "./actions";
import "./components/theme.css";
import "./components/components.css";
import "./components/controls.css";
import "./components/map/map.css";
import { PrecisionSlider, Segments } from "./components/controls";
import { MapMarker, MapView } from "./components/map/map";
import { Plot, PlotCircle, PlotCurve, PlotLine, PlotPoint, PlotSegment, PlotVector } from "./components/plot";
import { Figure } from "./components/figure";
import { SearchImage } from "./components/search-image";
import { mathFunctions } from "./math-functions";

export const openUiLibrary = intelligentUiLibrary.extend({
  components: {
    add: [SearchImage, Figure, MapView, MapMarker, Plot, PlotLine, PlotSegment, PlotVector, PlotPoint, PlotCircle, PlotCurve],
    // Keep the installed library's schemas, bindings and descriptions for saved answers.
    override: [
      { ...intelligentUiLibrary.components.Slider, component: PrecisionSlider },
      { ...intelligentUiLibrary.components.SegmentedControl, component: Segments },
    ],
  },
  functions: { add: mathFunctions },
  actions: { add: actions },
});
