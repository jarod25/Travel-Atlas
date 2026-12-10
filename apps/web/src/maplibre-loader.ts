import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

// MapLibre 6 resolves its worker at runtime. Let Vite bundle its dependencies
// and use the emitted URL before creating the first map.
setWorkerUrl(workerUrl);

export { Map, addProtocol } from 'maplibre-gl';
