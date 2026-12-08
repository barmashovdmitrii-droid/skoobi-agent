//! Input and error handling for the interactive apps.
use crate::{base_url, loopback};
use reqwest::Url;
use serde::{Deserialize, Serialize};
pub const URL_ERROR: &str = "Укажите базовый адрес HTTPS или HTTP на этом устройстве.";
const KEY_ERROR: &str = "Проверьте формат ключа API.";
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Openai,
    Ollama,
}

pub fn endpoint(raw: &str) -> Result<Url, &'static str> {
    if raw.len() > 2048 || raw.contains(|c: char| c == '\\' || c.is_control() || c.is_whitespace())
    {
        return Err(URL_ERROR);
    }
    let (_, rest) = raw.split_once("://").ok_or(URL_ERROR)?;
    if rest
        .split(['/', '?', '#'])
        .next()
        .is_none_or(|s| s.is_empty() || s.contains('@'))
    {
        return Err(URL_ERROR);
    }
    let url = base_url(raw).map_err(|_| URL_ERROR)?;
    let host = url.host_str().ok_or(URL_ERROR)?;
    if url.scheme() == "http" && !loopback(host) {
        return Err(URL_ERROR);
    }
    Ok(url)
}
pub fn valid_model(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}
pub fn check_key(key: Option<&str>) -> Result<(), &'static str> {
    if key.is_some_and(|s| s.len() > 4096 || !s.bytes().all(|b| b.is_ascii_graphic())) {
        return Err(KEY_ERROR);
    }
    Ok(())
}

pub fn check_question(text: &str) -> Result<(), &'static str> {
    if text.trim().is_empty() || text.len() > 32768 {
        return Err("Введите вопрос длиной до 32 КБ.");
    }
    Ok(())
}

pub fn error_for_provider(error: &str) -> &'static str {
    match error {
        "Model gateway timed out" => "Сервер модели не ответил за 60 секунд.",
        "Model gateway request failed" => "Проверьте адрес сервера и подключение к сети.",
        "ModelGateway provider error: HTTP 401" | "ModelGateway provider error: HTTP 403" => {
            "Сервер отклонил доступ. Проверьте ключ API."
        }
        "ModelGateway provider error: HTTP 404" => "Сервер не нашёл модель или адрес запроса.",
        "ModelGateway provider error: HTTP 429" => {
            "Сервер ограничил число запросов. Попробуйте позже."
        }
        "No visible response" => "Модель не вернула текстовый ответ.",
        _ => "Сервер не вернул ожидаемый ответ модели. Проверьте адрес и название модели.",
    }
}
