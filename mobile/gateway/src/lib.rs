//! Model requests and private notes for the Android client.
pub mod notes;
pub mod settings;

use reqwest::{Url, blocking::Client, redirect};
use serde_json::{Value, json};
use std::{
    io::Read,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};

const MAX_RESPONSE_BYTES: u64 = 8 * 1024 * 1024;

pub struct Gateway {
    endpoint: Url,
    model: String,
    api_key: Option<String>,
    client: Client,
}

fn base_url(base: &str) -> Result<Url, &'static str> {
    let url = Url::parse(base).map_err(|_| "Invalid model gateway URL")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Expected an HTTP(S) gateway base URL without credentials, query, or fragment");
    }
    Ok(url)
}

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "localhost.")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

impl Gateway {
    pub fn new(
        base: &str,
        model: String,
        api_key: Option<String>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let url = base_url(base)?;
        let endpoint = Url::parse(&format!(
            "{}/chat/completions",
            url.as_str().trim_end_matches('/')
        ))
        .map_err(|_| "Invalid completion endpoint")?;
        let host = url.host_str().ok_or("Missing model gateway hostname")?;
        let local = loopback(host);
        let api_key = api_key.filter(|key| !key.is_empty());
        if url.scheme() == "http" && api_key.is_some() && !local {
            return Err("A model gateway bearer key requires HTTPS or a loopback endpoint".into());
        }
        let mut client = Client::builder()
            .timeout(timeout)
            .redirect(redirect::Policy::none());
        if local {
            client = client.no_proxy();
        }
        if matches!(host, "localhost" | "localhost.") {
            // Never resolve a cleartext localhost credential through an external DNS server.
            let addresses = [
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ];
            client = client.resolve_to_addrs(host, &addresses);
        }
        let client = client
            .build()
            .map_err(|_| "Could not initialize HTTP client")?;
        Ok(Self {
            endpoint,
            model,
            api_key,
            client,
        })
    }

    pub fn chat(&self, messages: &[Value]) -> Result<String, String> {
        let message = self.message(messages)?;
        let text = format_outbound(&content_text(&message));
        if text.is_empty() {
            return Err("No visible response".into());
        }
        Ok(text)
    }

    fn message(&self, messages: &[Value]) -> Result<Value, String> {
        let body = json!({"model": self.model, "stream": false, "messages": messages});
        let mut request = self.client.post(self.endpoint.clone()).json(&body);
        if let Some(key) = &self.api_key {
            request = request.bearer_auth(key);
        }
        let response = request.send().map_err(|err| {
            if err.is_timeout() {
                "Model gateway timed out"
            } else {
                "Model gateway request failed"
            }
        })?;
        if !response.status().is_success() {
            return Err(format!(
                "ModelGateway provider error: HTTP {}",
                response.status().as_u16()
            ));
        }
        let mut data = Vec::new();
        response
            .take(MAX_RESPONSE_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|_| "Could not read model gateway response")?;
        if data.len() as u64 > MAX_RESPONSE_BYTES {
            return Err("Model gateway response exceeds size limit".into());
        }
        let mut response: Value =
            serde_json::from_slice(&data).map_err(|_| "Invalid model gateway JSON response")?;
        response
            .pointer_mut("/choices/0/message")
            .filter(|value| value.is_object())
            .map(Value::take)
            .ok_or_else(|| "Model gateway response has no first message".into())
    }
}

fn content_text(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.as_str().or_else(|| part["text"].as_str()))
            .collect(),
        _ => String::new(),
    }
}

fn trim_js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
        '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn format_outbound(mut input: &str) -> String {
    let mut visible = String::new();
    while let Some((before, after)) = input.split_once("<internal>") {
        let Some((_, remainder)) = after.split_once("</internal>") else {
            break;
        };
        visible.push_str(before);
        input = remainder;
    }
    visible.push_str(input);
    visible.trim_matches(trim_js_whitespace).to_owned()
}
