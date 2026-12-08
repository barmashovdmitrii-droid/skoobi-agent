//! The app keeps the two CPU sessions warm between dictations.
use ort::session::Session;
use serde::Deserialize;
use skoobi_gigaam::{RATE, Result, load, recognize, tokens};
use std::{path::PathBuf, sync::Mutex};

pub const MAX_SAMPLES: usize = RATE * 120;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Files {
    directory: PathBuf,
    runtime: PathBuf,
}

struct Russian {
    preprocessor: Session,
    encoder: Session,
    vocabulary: Vec<String>,
}

impl Russian {
    fn open(files: &Files) -> Result<Self> {
        let env = ort::init_from(&files.runtime)?.build()?;
        Ok(Self {
            preprocessor: load(&env, files.directory.join("gigaam_v3.onnx"))?,
            encoder: load(&env, files.directory.join("gigaam.onnx"))?,
            vocabulary: tokens(files.directory.join("vocab.txt"))?,
        })
    }
}

static RUSSIAN: Mutex<Option<Russian>> = Mutex::new(None);

pub fn transcribe(files: Files, samples: &[i16]) -> Result<String> {
    if samples.len() > MAX_SAMPLES {
        return Err("recording exceeds the dictation limit".into());
    }
    // Trim pauses around the button taps. Keep quiet consonants at both edges.
    let audible = |sample: &i16| sample.unsigned_abs() > 32;
    let Some(first) = samples.iter().position(audible) else {
        return Ok(String::new());
    };
    let last = samples.iter().rposition(audible).unwrap_or(first);
    let samples =
        &samples[first.saturating_sub(RATE / 4)..(last + 1 + RATE / 4).min(samples.len())];
    if samples.len() < RATE / 8 {
        return Ok(String::new());
    }
    let mut state = RUSSIAN.lock().map_err(|_| "recognizer unavailable")?;
    if state.is_none() {
        *state = Some(Russian::open(&files)?);
    }
    let engine = state.as_mut().ok_or("recognizer unavailable")?;
    let audio: Vec<_> = samples.iter().map(|&x| f32::from(x) / 32768.0).collect();
    let text = recognize(
        &mut engine.preprocessor,
        &mut engine.encoder,
        &engine.vocabulary,
        &audio,
    )?;
    Ok(text.map(|(s, _)| s).unwrap_or_default())
}
