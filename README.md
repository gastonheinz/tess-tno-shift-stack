# Observatorio TNO — NASA TESS Shift-and-Stack Discovery Pipeline

An open-source computational astronomy workbench and autonomous 360° ecliptic **Shift-and-Stack** search pipeline for faint **Trans-Neptunian Objects (TNOs)** and outer Solar System dwarf-planet candidates using real **NASA TESS Full-Frame Image (FFI)** FITS cubes from MAST, **DESI Legacy Survey DR10** (DECam) cutouts, and live **NASA/JPL Small-Body Database (SBDB)** cross-matching.

## Scientific Pipeline

1. **Real NASA MAST TESSCut Ingestion (`src/server/tessShiftStack.ts`)**
   - Pure TypeScript/Node.js ZIP + FITS binary table parser with full WCS coordinate reconstruction (`CRPIX`, `CRVAL`, `PC1_1..PC2_2`, `CDELT1/2`).
   - Handles both 200-second deep cadence (~9,000–11,000 exposures per 25-day sector) and 600-second Cycle 4 sectors.
2. **Background & Artifact Suppression**
   - 1-hour robust median binning to suppress cosmic rays and short-timescale jitter.
   - Per-frame 2D linear plane subtraction to remove correlated Earthshine and zodiacal background ramps.
   - Static sky star-template subtraction plus 2-pixel dilated halo masking around bright field stars (`>450 e⁻/s`) to eliminate focus-drift PSF false positives.
3. **Empirically Calibrated Shift-and-Stack & Multi-Check Vetting**
   - Evaluates a physical opposition parallactic velocity grid covering outer Solar System distances (~35–250 AU).
   - Normalizes stacked significance empirically via robust Median Absolute Deviation (MAD) rather than theoretical uncorrelated noise.
   - Requires every candidate to pass four independent checks:
     - **Split-Half Consistency (H1 & H2):** independent detections in Days 1–12 and Days 13–25.
     - **Anti-Reverse-Velocity Check (`-v`):** rejects symmetric background ramps and correlated systematics.
     - **Anti-Stationary Check (`v = 0`):** rejects residual static stars and variable-star wings.
     - **Wing Excess Rejection:** verifies detections do not sit on bright stellar PSF wings.
4. **Live Benchmark Validation on Real TESS FFI Data**
   - **136199 Eris** (Sector 70, `r ≈ 94.8 AU`, `V = 18.6`): recovered cleanly at `~17σ` with matching H1/H2 peaks.
   - **90377 Sedna** (Sector 71, `r ≈ 82.7 AU`, `V = 20.8`): recovered near the TESS FFI detection floor at `~5.8σ`.
5. **360° Ecliptic Autonomous Campaign & Cloud Archival (`src/server/overnightHunter.ts`)**
   - Continuously sweeps 2,400+ ecliptic and high-inclination (`±0.35°`, `±0.75°`, `±1.15°`) sky tiles across NASA TESS Sectors 42–46, 70–72, 91, and 92.
   - Permanently archives explored tile keys and full candidate discovery dossiers (J2000 coordinates, epoch JD, velocity vector, SNR diagnostics, and 3-epoch **IAU Minor Planet Center 80-column astrometry**, observatory code `C57`) in Firebase Firestore.

## Stack

- **Frontend:** React 19, TypeScript, Tailwind CSS v4, interactive HTML5 Canvas FITS & velocity-heatmap viewports.
- **Backend:** Express + Node.js (`server.ts`) proxying NASA MAST TESSCut, DESI Legacy Survey DR10, and NASA/JPL SBDB with strict input validation.
- **Persistence:** Firebase Firestore + Google Authentication with hardened security rules (`firestore.rules`).

## Running Locally

```bash
npm install
npm run dev
```

The observatory runs on `http://localhost:3000`.

## Author

**Gastón Heinz** — Independent Citizen Scientist (Astronomy)  
ORCID: [0009-0000-7268-8623](https://orcid.org/0009-0000-7268-8623)
