// Breadboard's OpenUI component library: @openuidev/intelligent-ui-library
// plus the open-intelligent-ui demo's photo, map and clipboard pieces (MIT,
// see LICENSE.open-intelligent-ui). A program can use only what is listed here.
import { library as intelligentUiLibrary } from "@openuidev/intelligent-ui-library";
import { actions } from "./actions";
import "./components/theme.css";
import "./components/components.css";
import "./components/map/map.css";
import { MapMarker, MapView } from "./components/map/map";
import { Plot, PlotLine, PlotPoint, PlotSegment, PlotVector } from "./components/plot";
import { SearchImage } from "./components/search-image";

export const openUiLibrary = intelligentUiLibrary.extend({
  components: { add: [SearchImage, MapView, MapMarker, Plot, PlotLine, PlotSegment, PlotVector, PlotPoint] },
  actions: { add: actions },
});
