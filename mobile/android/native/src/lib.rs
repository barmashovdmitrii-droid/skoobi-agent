//! JNI transports bounded UTF-8 JSON. Model credentials are used only for the requested origin.
mod voice;
use jni_sys::{JNIEnv, jbyteArray, jclass, jshortArray};
use serde::Deserialize;
use serde_json::{Value, json};
use skoobi_gateway::{
    Gateway,
    settings::{
        Kind, URL_ERROR, check_key, check_question, endpoint, error_for_provider, valid_model,
    },
};
use std::{panic::catch_unwind, path::PathBuf, ptr, time::Duration};

const MAX_INPUT: usize = 256 * 1024;
const INPUT: &str = "Не удалось прочитать запрос приложения.";

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Validate(ModelRequest),
    Ask(ModelRequest),
    Dictate(voice::Files),
    NoteSave(NoteRequest),
    NoteSearch(NoteRequest),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteRequest {
    directory: PathBuf,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRequest {
    kind: Kind,
    url: String,
    model: String,
    key: Option<String>,
    text: Option<String>,
}

fn handle(input: &[u8], samples: &[i16]) -> Result<Value, &'static str> {
    if input.len() > MAX_INPUT {
        return Err(INPUT);
    }
    use skoobi_gateway::notes;
    let result = match serde_json::from_slice(input).map_err(|_| INPUT)? {
        Request::Dictate(files) => {
            let text = voice::transcribe(files, samples)
                .map_err(|_| "Не удалось запустить распознавание GigaAM на этом устройстве.")?;
            return Ok(json!({"ok":true,"text":text}));
        }
        Request::Validate(r) => return model_request(r, false),
        Request::Ask(r) => return model_request(r, true),
        Request::NoteSave(r) => notes::save(&r.directory, &r.text)?,
        Request::NoteSearch(r) => notes::search(&r.directory, &r.text)?,
    };
    Ok(json!({"ok":true,"notes":result.notes,"more":result.more}))
}

fn model_request(r: ModelRequest, ask: bool) -> Result<Value, &'static str> {
    let url = endpoint(r.url.trim())?;
    let model = r.model.trim();
    if !valid_model(model) {
        return Err("Укажите название модели.");
    }
    check_key(r.key.as_deref())?;
    if !ask {
        if r.text.is_some() {
            return Err(INPUT);
        }
        Ok(
            json!({"ok":true,"kind":r.kind,"url":url.as_str().trim_end_matches('/'),"origin":url.origin().ascii_serialization(),"model":model}),
        )
    } else {
        let text = r.text.ok_or(INPUT)?;
        check_question(&text)?;
        let gateway = Gateway::new(url.as_str(), model.into(), r.key, Duration::from_secs(60))
            .map_err(|_| URL_ERROR)?;
        let reply = gateway
            .chat(&[json!({"role":"user","content":text})])
            .map_err(|e| error_for_provider(&e))?;
        Ok(json!({"ok":true,"text":reply}))
    }
}

// Android supports JNI 1.6. These four array functions and ExceptionCheck need only 1.2.
// Byte arrays preserve Supplementary Unicode and NUL without JNI's modified UTF-8 encoding.
#[unsafe(no_mangle)]
unsafe extern "system" fn Java_org_skoobi_app_SkoobiActivity_gateway(
    env: *mut JNIEnv,
    _class: jclass,
    input: jbyteArray,
    pcm: jshortArray,
) -> jbyteArray {
    if env.is_null() || unsafe { (*env).is_null() } {
        return ptr::null_mut();
    }
    // SAFETY: ART passes the current thread's JNI environment and a local byte[] reference.
    let api = unsafe { &(**env).v1_2 };
    let response = catch_unwind(|| {
        let size = if input.is_null() {
            0
        } else {
            unsafe { (api.GetArrayLength)(env, input) }
        };
        if !(1..=MAX_INPUT as i32).contains(&size) {
            return Err(INPUT);
        }
        let mut bytes = vec![0u8; size as usize];
        unsafe { (api.GetByteArrayRegion)(env, input, 0, size, bytes.as_mut_ptr().cast()) };
        if unsafe { (api.ExceptionCheck)(env) } {
            return Err(INPUT);
        }
        let mut samples = Vec::new();
        if !pcm.is_null() {
            let count = unsafe { (api.GetArrayLength)(env, pcm) };
            if !(0..=voice::MAX_SAMPLES as i32).contains(&count) {
                return Err(INPUT);
            }
            samples.resize(count as usize, 0i16);
            unsafe { (api.GetShortArrayRegion)(env, pcm, 0, count, samples.as_mut_ptr()) };
            if unsafe { (api.ExceptionCheck)(env) } {
                return Err(INPUT);
            }
        }
        handle(&bytes, &samples)
    })
    .unwrap_or(Err(INPUT))
    .unwrap_or_else(|e| json!({"ok":false,"error":e}))
    .to_string();
    if unsafe { (api.ExceptionCheck)(env) } {
        return ptr::null_mut();
    }
    let Ok(size) = i32::try_from(response.len()) else {
        return ptr::null_mut();
    };
    let out = unsafe { (api.NewByteArray)(env, size) };
    if !out.is_null() {
        unsafe { (api.SetByteArrayRegion)(env, out, 0, size, response.as_ptr().cast()) }
    }
    out
}

#[cfg(test)]
mod tests;
