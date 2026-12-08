//! Offline Russian and multilingual CTC recognition for the Skoobi voice worker.
use ort::{environment::Environment, session::Session, value::Tensor};
use std::{env, fs, path::Path, process::ExitCode};

use skoobi_gigaam::{RATE, Result, lift_quiet_speech, load, recognize, tokens};

fn read_pcm(path: &Path) -> Result<Vec<f32>> {
    let mut reader = hound::WavReader::open(path)?;
    let spec = reader.spec();
    if spec.channels != 1
        || spec.sample_rate != RATE as u32
        || spec.bits_per_sample != 16
        || spec.sample_format != hound::SampleFormat::Int
        || reader.len() as usize > 1800 * RATE
    {
        return Err("expected bounded 16 kHz mono PCM".into());
    }
    Ok(reader
        .samples::<i16>()
        .map(|s| s.map(|v| f32::from(v) / 32768.0))
        .collect::<std::result::Result<_, _>>()?)
}

// The input is already decoded by the parent. Inspect overlapping windows all
// the way to the end: a single language label for the first phrase misses switches.
#[derive(Default)]
struct Language {
    russian: bool,
    unsupported: bool,
    detected: Option<String>,
    probability: Option<f32>,
}

fn classify(env: &Environment, dir: &Path, audio: &[f32]) -> Result<Language> {
    if audio.len() < RATE / 2 {
        return Ok(Language::default());
    }
    let mut model = load(env, dir.join("voxlingua107.onnx"))?;
    let map: std::collections::BTreeMap<String, serde_json::Value> =
        serde_json::from_slice(&fs::read(dir.join("lang_map.json"))?)?;
    let labels: Vec<&str> = (0..map.len())
        .map(|i| {
            map.get(&i.to_string())
                .and_then(|v| v["iso"].as_str())
                .ok_or("invalid language map")
        })
        .collect::<std::result::Result<_, _>>()?;
    let width = audio.len().min(4 * RATE);
    let distance = audio.len() - width;
    let steps = distance.div_ceil(3 * RATE);
    let mut first = None;
    let mut consistent = true;
    let mut russian = true;
    let mut outside = true;
    let mut confidence = 1.0_f32;
    for i in 0..=steps {
        let start = if steps == 0 {
            0
        } else {
            i as u64 * distance as u64 / steps as u64
        } as usize;
        let window = &audio[start..start + width];
        if window.iter().all(|x| x.abs() < 0.0001) {
            continue;
        }
        let result = model
            .run(ort::inputs!["audio" => Tensor::from_array(([1,width], window.to_vec()))?])?;
        let (_, logits) = result["logits"].try_extract_tensor::<f32>()?;
        if logits.len() != labels.len() {
            return Err("invalid language output".into());
        }
        let (winner, &max) = logits
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .ok_or("empty language output")?;
        let probability = 1.0 / logits.iter().map(|v| (v - max).exp()).sum::<f32>();
        if !probability.is_finite() {
            return Err("invalid probability".into());
        }
        let lang = labels[winner];
        consistent &= *first.get_or_insert(lang) == lang;
        confidence = confidence.min(probability);
        russian &= lang == "ru" && probability >= 0.65;
        outside &= !matches!(lang, "ru" | "kk" | "en" | "ky" | "uz") && probability >= 0.8;
    }
    let detected = first.filter(|_| consistent).map(str::to_owned);
    let probability = detected.as_ref().map(|_| confidence);
    Ok(Language {
        russian: first.is_some() && russian,
        unsupported: first.is_some() && outside,
        detected,
        probability,
    })
}

fn decode(
    env: &Environment,
    pre: &mut Session,
    dir: &Path,
    model: &str,
    vocab: &str,
    audio: &[f32],
) -> Result<Option<(String, f32)>> {
    let vocabulary = tokens(dir.join(vocab))?;
    let mut model = load(env, dir.join(model))?;
    recognize(pre, &mut model, &vocabulary, audio)
}

fn transcript() -> Result<serde_json::Value> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let (language, input, details) = match args.as_slice() {
        [input] => ("auto", input, false),
        [flag, lang, input] if flag == "--details" => {
            (lang.to_str().ok_or("invalid language")?, input, true)
        }
        _ => return Err("expected [--details LANGUAGE] FILE.wav".into()),
    };
    let exe = env::current_exe()?;
    let dir = exe.parent().ok_or("missing model directory")?;
    let mut audio = read_pcm(Path::new(input))?;
    let runtime = format!(
        "{}onnxruntime{}",
        env::consts::DLL_PREFIX,
        env::consts::DLL_SUFFIX
    );
    let environment = ort::init_from(dir.join(runtime))?.build()?;
    let route = match language {
        "auto" => classify(&environment, dir, &audio).unwrap_or_default(),
        "ru" | "kk" | "en" | "ky" | "uz" => Language {
            russian: language == "ru",
            ..Language::default()
        },
        _ => return Err("unsupported requested language".into()),
    };
    let (mut engine, mut recognition) = ("multilingual", None);
    if details && route.unsupported {
        engine = "unsupported";
    } else if audio.len() >= RATE / 8 {
        let mut pre = load(&environment, dir.join("gigaam_v3.onnx"))?;
        if route.russian {
            recognition = decode(
                &environment,
                &mut pre,
                dir,
                "gigaam.onnx",
                "vocab.txt",
                &audio,
            )
            .ok()
            .flatten();
        }
        if recognition.is_some() {
            engine = "russian";
        } else {
            lift_quiet_speech(&mut audio);
            recognition = decode(
                &environment,
                &mut pre,
                dir,
                "multilingual.onnx",
                "multilingual_vocab.txt",
                &audio,
            )?;
        }
    }
    let (text, mean) = recognition.unzip();
    let mut output = serde_json::json!({"engine":engine, "text":text.unwrap_or_default()});
    if details {
        output["language"] = serde_json::json!(route.detected);
        output["languageProbability"] = serde_json::json!(route.probability);
        output["meanTokenLogProbability"] = serde_json::json!(mean);
    }
    Ok(output)
}

fn main() -> ExitCode {
    match transcript() {
        Ok(output) => {
            println!("{output}");
            ExitCode::SUCCESS
        }
        Err(_) => ExitCode::FAILURE,
    }
}
