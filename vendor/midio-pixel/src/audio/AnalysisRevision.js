// midio-pixel aa50582: src/audio/AnalysisRevision.js (copied unmodified apart from this line)
// Analysis identity changes when musical coordinates change, independently
// of the bundle's binary layout. Old bar grids must be recomputed.
// v5: chords, key and key regions from Harmony.js; the downbeat may be
// placed by harmonic change; 3:2 tempo relatives; section cuts on
// passage-level harmony. Earlier bundles hold the earlier reading.
export const ANALYSIS_REVISION = 'analysis-v5';
