//! Acoustic inference shared by the desktop voice worker and Android dictation.
use ort::{environment::Environment, session::Session, value::Tensor};
use std::{error::Error, fs, path::PathBuf};

pub type Result<T> = std::result::Result<T, Box<dyn Error>>;
pub const RATE: usize = 16_000;
const FRAME: usize = 640;

pub fn load(env: &Environment, path: PathBuf) -> Result<Session> {
    // INT8 CPU kernels start immediately. The macOS automatic policy otherwise
    // recompiles the graphs for Core ML at the start of each voice message.
    Ok(Session::builder(env)?
        .with_auto_device(ort::session::builder::AutoDevicePolicy::PreferCPU)?
        .with_intra_threads(4)?
        .with_inter_threads(1)?
        .commit_from_file(path)?)
}

pub fn tokens(path: PathBuf) -> Result<Vec<String>> {
    let mut pieces = Vec::new();
    for line in fs::read_to_string(path)?.lines() {
        let (text, id) = line.rsplit_once(' ').ok_or("invalid token")?;
        if id.parse::<usize>()? != pieces.len() {
            return Err("unordered vocabulary".into());
        }
        pieces.push(text.replace('▁', " "));
    }
    if pieces.last().map(String::as_str) != Some("<blk>") {
        return Err("missing CTC blank".into());
    }
    Ok(pieces)
}

// Keep the middle frames of overlapping encoder windows. All core boundaries
// are exact multiples of the output stride. Carry the CTC blank/repeat state
// across them so words spanning a boundary are decoded once.
pub fn recognize(
    pre: &mut Session,
    model: &mut Session,
    vocab: &[String],
    audio: &[f32],
) -> Result<Option<(String, f32)>> {
    const CORE: usize = 16 * RATE;
    const CONTEXT: usize = 2 * RATE;
    let blank = vocab.len() - 1;
    let mut previous = blank;
    let mut log_prob_sum = 0.0;
    let mut emitted = 0usize;
    let mut text = String::new();
    for start in (0..audio.len()).step_by(CORE) {
        let end = (start + CORE).min(audio.len());
        let left = start.saturating_sub(CONTEXT);
        let right = (end + CONTEXT).min(audio.len());
        let piece = &audio[left..right];
        let features = pre.run(ort::inputs![
            "waveforms" => Tensor::from_array(([1,piece.len()], piece.to_vec()))?,
            "waveforms_lens" => Tensor::from_array(([1], vec![piece.len() as i64]))?,
        ])?;
        let result = model.run(ort::inputs![
            "features" => &features["features"], "feature_lengths" => &features["features_lens"],
        ])?;
        let (shape, values) = result["log_probs"].try_extract_tensor::<f32>()?;
        if shape.len() != 3 || shape[0] != 1 || shape[2] != vocab.len() as i64 {
            return Err("invalid CTC output".into());
        }
        let limit = if end == audio.len() {
            usize::MAX
        } else {
            CORE / FRAME
        };
        for frame in values
            .chunks_exact(vocab.len())
            .skip((start - left) / FRAME)
            .take(limit)
        {
            let (id, log_prob) = frame
                .iter()
                .copied()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .ok_or("empty CTC frame")?;
            if id != previous && id != blank {
                text.push_str(&vocab[id]);
                log_prob_sum += log_prob;
                emitted += 1;
            }
            previous = id;
        }
    }
    let mean = log_prob_sum / emitted.max(1) as f32;
    Ok((emitted != 0 && mean >= 0.78_f32.ln()).then(|| (text.trim().to_owned(), mean)))
}

// A forwarded clip or a second speaker can be much quieter than the first.
// A bounded, smoothly interpolated gain preserves the quiet part in the same
// acoustic context without cutting the recording at a language boundary.
pub fn lift_quiet_speech(audio: &mut [f32]) {
    let hop = RATE / 2;
    let gain: Vec<f32> = (0..audio.len())
        .step_by(hop)
        .map(|at| {
            let span = &audio[at.saturating_sub(hop / 2)..(at + hop / 2).min(audio.len())];
            let rms = (span.iter().map(|s| s * s).sum::<f32>() / span.len() as f32).sqrt();
            (0.055 / rms.max(0.001)).clamp(1.0, 12.0)
        })
        .collect();
    for (i, sample) in audio.iter_mut().enumerate() {
        let index = i / hop;
        let next = gain.get(index + 1).copied().unwrap_or(gain[index]);
        let factor = gain[index] + (next - gain[index]) * ((i % hop) as f32 / hop as f32);
        *sample = (*sample * factor).clamp(-1.0, 1.0);
    }
}
