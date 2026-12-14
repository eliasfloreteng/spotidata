//! How a track sounds, heard by a model rather than read from tags.
//!
//! Essentia's Discogs-EffNet (MTG, Universitat Pompeu Fabra; CC BY-NC-SA 4.0)
//! was trained to tell 400 Discogs styles apart from audio alone. For each
//! file it gives the styles it hears and an embedding, 1280 numbers where
//! tracks that sound alike lie close together: what Spotidata's sorter
//! compares a song against the songs of a playlist with.
//!
//! The model listens to mel spectrograms of 128 frames (about two seconds).
//! Three half-minute excerpts, at a fifth, half and four fifths of the track,
//! are cut into such patches; the patches' answers are averaged. The front end
//! is Essentia's `TensorflowInputMusiCNN`, rebuilt here to the same numbers:
//! the model only knows spectrograms made exactly that way.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{anyhow, Context, Result};
use ort::session::Session;
use ort::value::Tensor;
use realfft::RealFftPlanner;
use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};

/// The model, as its file is named; stored with every sound, so a new model
/// hears everything again.
pub const MODEL: &str = "discogs-effnet-bsdynamic-1";
/// Numbers in an embedding.
pub const EMBEDDING: usize = 1280;
/// The styles kept with a sound: the strongest ones, enough to say what it is.
const STYLES_KEPT: usize = 10;

const RATE: usize = 16_000;
const FRAME: usize = 512;
const HOP: usize = 256;
const BANDS: usize = 96;
const PATCH: usize = 128;
/// Essentia's default: a patch about every second.
const PATCH_HOP: usize = 62;
const EXCERPT_SECS: f64 = 30.0;
const EXCERPTS_AT: [f64; 3] = [0.2, 0.5, 0.8];

/// What the model heard in one file.
#[derive(Debug, Clone)]
pub struct Sound {
    pub embedding: Vec<f32>,
    /// The strongest styles, `Genre---Style` as Discogs names them, with how
    /// sure the model is (0–1), strongest first.
    pub styles: Vec<(String, f32)>,
}

/// The model and what it needs to listen, shared by whoever listens. The
/// model itself is loaded only while there is something to hear
/// ([`Listener::load`], [`Listener::unload`]): with what its runs left behind
/// it came to 900 MB that sat idle in swap between batches of new tracks.
pub struct Listener {
    model: PathBuf,
    threads: usize,
    session: Mutex<Option<Session>>,
    styles: Vec<String>,
    mel: Mel,
    /// ONNX Runtime allows one environment per process, ever: it is kept for
    /// as long as the listener, and only the session comes and goes.
    environment: ort::environment::Environment,
}

impl Listener {
    /// Reads the model's metadata (`<model>.onnx` and `<model>.json` side by
    /// side, as Essentia publishes them) and starts ONNX Runtime, without
    /// loading the model yet. `threads` caps the threads one inference may use.
    pub fn new(model: &Path, threads: usize) -> Result<Self> {
        let meta = model.with_extension("json");
        let meta: serde_json::Value = serde_json::from_slice(
            &std::fs::read(&meta).with_context(|| format!("reading {}", meta.display()))?,
        )
        .context("the model's metadata")?;
        let styles: Vec<String> = serde_json::from_value(meta["classes"].clone()).context("the model's styles")?;
        let environment = ort::init()
            .with_name("deckhand")
            .with_telemetry(false)
            .build()
            .map_err(|e| anyhow!("starting ONNX Runtime: {e}"))?;
        Ok(Self {
            model: model.to_path_buf(),
            threads,
            session: Mutex::new(None),
            styles,
            mel: Mel::new(),
            environment,
        })
    }

    /// Loads the model, unless it is loaded already. True if it was loaded now.
    pub fn load(&self) -> Result<bool> {
        let mut session = self.session.lock().map_err(|_| anyhow!("the model's lock is poisoned"))?;
        if session.is_some() {
            return Ok(false);
        }
        let loading = |e: &dyn std::fmt::Display| anyhow!("loading {}: {e}", self.model.display());
        *session = Some(
            Session::builder(&self.environment)
                .map_err(|e| loading(&e))?
                .with_intra_threads(self.threads)
                .map_err(|e| loading(&e))?
                .commit_from_file(&self.model)
                .map_err(|e| loading(&e))?,
        );
        Ok(true)
    }

    /// Lets go of the model and of the memory its runs left behind. True if
    /// it was loaded.
    pub fn unload(&self) -> bool {
        let Ok(mut session) = self.session.lock() else {
            return false;
        };
        let Some(session) = session.take() else {
            return false;
        };
        drop(session);
        // What the session and the decoding freed goes back to glibc's free
        // lists, of the blocking threads' arenas, and stays there; trimming
        // hands it back to the system.
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        // SAFETY: malloc_trim only walks the allocator's own free lists.
        unsafe {
            libc::malloc_trim(0);
        }
        true
    }

    /// Listens to one file, with the model [loaded](Self::load) first. The
    /// model runs once per excerpt: all the patches at once peaked at 400 MB,
    /// of a container capped at 1 GB; one excerpt at a time, 240 MB.
    pub fn listen(&self, path: &Path) -> Result<Sound> {
        let excerpts = excerpts(path)?;
        let mut embedding = vec![0.0f32; EMBEDDING];
        let mut activations = vec![0.0f32; self.styles.len()];
        let mut n = 0;
        for excerpt in &excerpts {
            let frames = self.mel.frames(excerpt);
            let count = frames.len() / BANDS;
            let mut patches: Vec<f32> = Vec::new();
            let mut here = 0;
            let mut start = 0;
            while start + PATCH <= count {
                patches.extend_from_slice(&frames[start * BANDS..(start + PATCH) * BANDS]);
                here += 1;
                start += PATCH_HOP;
            }
            if here == 0 {
                continue;
            }
            let input = Tensor::from_array(([here, PATCH, BANDS], patches)).map_err(|e| anyhow!("{e}"))?;
            let mut session = self.session.lock().map_err(|_| anyhow!("the model's lock is poisoned"))?;
            let session = session.as_mut().ok_or_else(|| anyhow!("the model is not loaded"))?;
            let outputs = session.run(ort::inputs!["melspectrogram" => input]).map_err(|e| anyhow!("{e}"))?;
            for (name, sum) in [("embeddings", &mut embedding), ("activations", &mut activations)] {
                let (_, values) = outputs[name].try_extract_tensor::<f32>().map_err(|e| anyhow!("{e}"))?;
                if values.len() != here * sum.len() {
                    return Err(anyhow!("{name}: {} numbers for {here} patches", values.len()));
                }
                for row in values.chunks_exact(sum.len()) {
                    for (o, v) in sum.iter_mut().zip(row) {
                        *o += v;
                    }
                }
            }
            n += here;
        }
        if n == 0 {
            return Err(anyhow!("too short to hear"));
        }
        #[allow(clippy::cast_precision_loss)]
        let n = n as f32;
        embedding.iter_mut().chain(activations.iter_mut()).for_each(|o| *o /= n);

        let mut order: Vec<usize> = (0..activations.len()).collect();
        order.sort_by(|&a, &b| activations[b].total_cmp(&activations[a]));
        let styles = order
            .into_iter()
            .take(STYLES_KEPT)
            .map(|i| (self.styles[i].clone(), activations[i]))
            .collect();
        Ok(Sound { embedding, styles })
    }
}

/// The three excerpts, mono at 16 kHz. A track shorter than the excerpts is
/// heard whole, once.
fn excerpts(path: &Path) -> Result<Vec<Vec<f32>>> {
    let mut stream = rbl_audio::MonoStream::open(path).map_err(|e| anyhow!("decoding: {e}"))?;
    let rate = stream.sample_rate() as usize;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss)]
    let length = (EXCERPT_SECS * rate as f64) as usize;

    // Where the excerpts lie needs the length; a file that does not say is
    // decoded whole first.
    let mut whole: Option<Vec<f32>> = None;
    let total = match stream.expected_frames() {
        Some(frames) => usize::try_from(frames).unwrap_or(usize::MAX),
        None => {
            let mut all = Vec::new();
            while let Some(chunk) = stream.next_chunk() {
                all.extend_from_slice(chunk);
            }
            let n = all.len();
            whole = Some(all);
            n
        }
    };
    let ranges: Vec<(usize, usize)> = if total <= length * EXCERPTS_AT.len() {
        vec![(0, total)]
    } else {
        EXCERPTS_AT
            .iter()
            .map(|at| {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss)]
                let start = ((total as f64 * at) as usize).saturating_sub(length / 2).min(total - length);
                (start, start + length)
            })
            .collect()
    };

    let mut excerpts: Vec<Vec<f32>> = ranges.iter().map(|(a, b)| Vec::with_capacity(b - a)).collect();
    let take = |at: usize, chunk: &[f32], excerpts: &mut Vec<Vec<f32>>| {
        for ((start, end), excerpt) in ranges.iter().zip(excerpts.iter_mut()) {
            let from = (*start).max(at);
            let to = (*end).min(at + chunk.len());
            if from < to {
                excerpt.extend_from_slice(&chunk[from - at..to - at]);
            }
        }
    };
    if let Some(all) = whole {
        take(0, &all, &mut excerpts);
    } else {
        let last = ranges.last().map_or(0, |r| r.1);
        let mut at = 0;
        while at < last {
            let Some(chunk) = stream.next_chunk() else { break };
            take(at, chunk, &mut excerpts);
            at += chunk.len();
        }
    }

    if rate == RATE {
        return Ok(excerpts);
    }
    let mut resampler =
        Fft::<f32>::new(rate, RATE, 1024, 1, FixedSync::Both).map_err(|e| anyhow!("resampling: {e}"))?;
    excerpts
        .iter()
        .filter(|e| !e.is_empty())
        .map(|excerpt| {
            let input = InterleavedSlice::new(excerpt.as_slice(), 1, excerpt.len()).map_err(|e| anyhow!("{e}"))?;
            let out = resampler.process_all(&input, excerpt.len(), None).map_err(|e| anyhow!("resampling: {e}"))?;
            Ok(out.take_data())
        })
        .collect()
}

/// Essentia's `TensorflowInputMusiCNN`: a Hann window (not normalised), the
/// magnitude spectrum, 96 Slaney mel bands of its power with unit-area
/// triangles up to 8 kHz, then log10(1 + 10000 x). In f32, as Essentia
/// computes it, down to how the band edges accumulate.
struct Mel {
    window: Vec<f32>,
    /// Per band: the first spectrum bin it covers and its weights from there.
    bands: Vec<(usize, Vec<f32>)>,
    fft: std::sync::Arc<dyn realfft::RealToComplex<f32>>,
}

impl Mel {
    fn new() -> Self {
        #[allow(clippy::cast_precision_loss)]
        let window = (0..FRAME)
            .map(|i| {
                let scale = std::f64::consts::TAU / (FRAME as f64 - 1.0);
                #[allow(clippy::cast_possible_truncation)]
                let w = (0.5 - 0.5 * (scale * i as f64).cos()) as f32;
                w
            })
            .collect();

        let to_mel = |hz: f32| -> f32 {
            let lin = 3.0 / 200.0;
            if hz < 1000.0 {
                hz * lin
            } else {
                1000.0 * lin + (hz / 1000.0).ln() / (6.4f32.ln() / 27.0)
            }
        };
        let to_hz = |mel: f32| -> f32 {
            let lin = 3.0 / 200.0;
            let min_log_mel = 1000.0 * lin;
            if mel < min_log_mel {
                mel / lin
            } else {
                1000.0 * ((mel - min_log_mel) * (6.4f32.ln() / 27.0)).exp()
            }
        };
        #[allow(clippy::cast_precision_loss)]
        let nyquist = RATE as f32 / 2.0;
        let (low, high) = (to_mel(0.0), to_mel(nyquist));
        #[allow(clippy::cast_precision_loss)]
        let step = (high - low) / (BANDS as f32 + 1.0);
        let mut edges = Vec::with_capacity(BANDS + 2);
        let mut mel = low;
        for _ in 0..BANDS + 2 {
            edges.push(to_hz(mel));
            mel += step;
        }

        let bins = FRAME / 2 + 1;
        #[allow(clippy::cast_precision_loss)]
        let scale = nyquist / (bins as f32 - 1.0);
        let bands = (0..BANDS)
            .map(|i| {
                let (lo, mid, hi) = (edges[i], edges[i + 1], edges[i + 2]);
                let (rise, fall) = (mid - lo, hi - mid);
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let (first, last) = ((lo / scale).ceil() as usize, ((hi / scale).floor() as usize).min(bins - 1));
                let area = (rise + fall) / 2.0;
                let weights = (first..=last)
                    .map(|j| {
                        #[allow(clippy::cast_precision_loss)]
                        let f = j as f32 * scale;
                        let w = if f < mid { (f - lo) / rise } else { (hi - f) / fall };
                        w / area
                    })
                    .collect();
                (first, weights)
            })
            .collect();

        Self { window, bands, fft: RealFftPlanner::<f32>::new().plan_fft_forward(FRAME) }
    }

    /// The mel frames of a signal, `BANDS` numbers each, one frame per hop
    /// that fits whole.
    fn frames(&self, signal: &[f32]) -> Vec<f32> {
        let mut out = Vec::new();
        let mut frame = self.fft.make_input_vec();
        let mut spectrum = self.fft.make_output_vec();
        let mut power = vec![0.0f32; FRAME / 2 + 1];
        let mut start = 0;
        while start + FRAME <= signal.len() {
            for ((f, s), w) in frame.iter_mut().zip(&signal[start..start + FRAME]).zip(&self.window) {
                *f = s * w;
            }
            if self.fft.process(&mut frame, &mut spectrum).is_err() {
                break;
            }
            for (p, c) in power.iter_mut().zip(&spectrum) {
                *p = c.norm_sqr();
            }
            for (first, weights) in &self.bands {
                let energy: f32 = weights.iter().zip(&power[*first..]).map(|(w, p)| w * p).sum();
                out.push((1.0 + 10_000.0 * energy).log10());
            }
            start += HOP;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A signal with something in every band: a chirp from 30 Hz to 7.9 kHz
    /// over one second, plus a little deterministic noise.
    fn chirp() -> Vec<f32> {
        let mut seed = 1u32;
        (0..RATE)
            .map(|i| {
                #[allow(clippy::cast_precision_loss)]
                let t = i as f64 / RATE as f64;
                let phase = std::f64::consts::TAU * (30.0 * t + (7900.0 - 30.0) / 2.0 * t * t);
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                #[allow(clippy::cast_precision_loss)]
                let noise = f64::from(seed >> 16) / 65536.0 - 0.5;
                #[allow(clippy::cast_possible_truncation)]
                let s = (0.5 * phase.sin() + 0.01 * noise) as f32;
                s
            })
            .collect()
    }

    /// The same numbers Essentia's own `TensorflowInputMusiCNN` gives for this
    /// signal (frames 0, 30 and 60; bands 0, 10, 40, 70 and 95), computed with
    /// essentia 2.1b6 in Python.
    #[test]
    fn mel_frames_match_essentia() {
        let frames = Mel::new().frames(&chirp());
        assert_eq!(frames.len() / BANDS, (RATE - FRAME) / HOP + 1);
        for (frame, band, want) in ESSENTIA {
            let got = frames[frame * BANDS + band];
            assert!((got - want).abs() <= 1e-3 * want.abs().max(1.0), "frame {frame} band {band}: {got} vs {want}");
        }
    }

    const ESSENTIA: [(usize, usize, f32); 15] = [
        (0, 0, 3.706_069),
        (0, 10, 2.270_802),
        (0, 40, 0.302_190),
        (0, 70, 0.195_514),
        (0, 95, 0.229_102),
        (30, 0, 0.379_524),
        (30, 10, 0.152_590),
        (30, 40, 0.041_647),
        (30, 70, 0.225_726),
        (30, 95, 0.139_513),
        (60, 0, 0.269_026),
        (60, 10, 0.221_284),
        (60, 40, 0.130_156),
        (60, 70, 0.069_775),
        (60, 95, 5.306_957),
    ];
}

#[cfg(test)]
mod real {
    /// Listens to a real file with the real model: `DECKHAND_SOUND_MODEL` and
    /// `DECKHAND_SOUND_FILE` name them. Prints what it heard.
    #[test]
    #[ignore = "needs the model and an audio file"]
    fn listens_to_a_file() {
        let (Ok(model), Ok(file)) = (std::env::var("DECKHAND_SOUND_MODEL"), std::env::var("DECKHAND_SOUND_FILE")) else {
            return;
        };
        let listener = super::Listener::new(model.as_ref(), 2).unwrap();
        assert!(listener.load().unwrap());
        let sound = listener.listen(file.as_ref()).unwrap();
        println!("styles {:?}", sound.styles);
        println!("embedding {:?}", &sound.embedding[..8]);
        assert_eq!(sound.embedding.len(), super::EMBEDDING);
    }
}
