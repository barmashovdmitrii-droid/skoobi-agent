use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};
const KEY: &str = "fixture-secret-that-must-not-be-returned";
fn request(op: &str, url: &str) -> Value {
    json!({"op":op,"kind":"openai","url":url,"model":"unit-model","key":KEY})
}
fn call(req: &Value) -> Result<Value, &'static str> {
    handle(&serde_json::to_vec(req).unwrap(), &[])
}
#[test]
fn settings_validate_only_https_or_loopback_and_never_return_the_key() {
    let saved = call(&request("validate", "  https://EXAMPLE.org:443/v1/  ")).unwrap();
    assert_eq!(
        saved,
        json!({"ok":true,"kind":"openai","url":"https://example.org/v1","origin":"https://example.org","model":"unit-model"})
    );
    for bad in [
        "http://example.org/v1",
        "http://localhost.example.org",
        "http://192.168.0.9/v1",
        "https://fixture@provider.invalid/v1",
        "https://@provider.invalid/v1",
        "https://provider.invalid/v1?secret=fixture",
        "https://provider.invalid/#fragment",
    ] {
        for key in [Value::Null, json!(KEY)] {
            let mut req = request("validate", bad);
            req["key"] = key;
            assert_eq!(call(&req), Err(URL_ERROR));
        }
    }
    let mut req = request("validate", "http://[::1]:11434/v1");
    req["kind"] = json!("ollama");
    assert_eq!(call(&req).unwrap()["origin"], "http://[::1]:11434");
    req["key"] = json!("Bearer\nfixture");
    assert!(call(&req).is_err());
    assert_eq!(handle(&[0xff], &[]), Err(INPUT));
}
fn server(status: &'static str, body: String) -> (String, thread::JoinHandle<(String, Value)>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let join = thread::spawn(move || {
        let (mut conn, _) = listener.accept().unwrap();
        conn.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
        let mut io = BufReader::new(&conn);
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            assert!(io.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" {
                break;
            }
            headers.push_str(&line);
        }
        let len = headers
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .and_then(|v| v.trim().parse::<usize>().ok())
            })
            .unwrap();
        let mut payload = vec![0; len];
        io.read_exact(&mut payload).unwrap();
        write!(
            conn,
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        (headers, serde_json::from_slice(&payload).unwrap())
    });
    (url, join)
}
#[test]
fn unicode_question_uses_shared_chat_request_and_only_visible_answer() {
    let question = "Здравствуйте 🐈\0どうも";
    let (url,seen)=server("200 OK",json!({"choices":[{"message":{"content":[" \u{feff}",{"text":"Ответ 🐈<internal>private</internal>"},"! "]}}]}).to_string());
    let mut req = request("ask", &url);
    req["text"] = json!(question);
    assert_eq!(call(&req).unwrap(), json!({"ok":true,"text":"Ответ 🐈!"}));
    let (headers, body) = seen.join().unwrap();
    assert!(headers.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"));
    assert!(
        headers
            .to_ascii_lowercase()
            .contains(&format!("authorization: bearer {KEY}"))
    );
    assert_eq!(
        body,
        json!({"model":"unit-model","stream":false,"messages":[{"role":"user","content":question}]})
    );
}
#[test]
fn upstream_errors_never_reflect_headers_body_or_credentials() {
    for (status, body, expected) in [
        (
            "401 Unauthorized",
            KEY.to_string(),
            "Сервер отклонил доступ. Проверьте ключ API.",
        ),
        (
            "200 OK",
            format!("invalid JSON {KEY}"),
            "Сервер не вернул ожидаемый ответ модели. Проверьте адрес и название модели.",
        ),
        (
            "200 OK",
            json!({"choices":[{"message":{"content":"<internal>scratch</internal>"}}]}).to_string(),
            "Модель не вернула текстовый ответ.",
        ),
    ] {
        let (url, seen) = server(status, body);
        let mut req = request("ask", &url);
        req["text"] = json!("question");
        assert_eq!(call(&req), Err(expected));
        seen.join().unwrap();
    }
}

#[test]
fn private_notes_are_found_after_reopening_without_model_settings() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let req =
        |op, dir: &std::path::Path, text: &str| call(&json!({"op":op,"directory":dir,"text":text}));
    let search =
        |dir: &std::path::Path, q: &str| req("note_search", dir, q).unwrap()["notes"].clone();
    assert_eq!(search(dir.path(), ""), json!([]));
    assert!(req("note_save", dir.path(), " \n ").is_err());
    assert!(req("note_save", dir.path(), &"a".repeat(8193)).is_err());
    let first = "Берёза 🌿 — 70%_остатка";
    let second = "Другая заметка";
    req("note_save", dir.path(), first).unwrap();
    req("note_save", dir.path(), second).unwrap();
    assert_eq!(search(dir.path(), ""), json!([second, first]));
    assert_eq!(search(dir.path(), "БЕРЁЗА"), json!([first]));
    assert_eq!(search(dir.path(), "%_"), json!([first]));
    assert_eq!(search(dir.path(), "missing"), json!([]));
    assert_eq!(search(other.path(), ""), json!([]));
    assert!(call(&json!({"op":"note_search","directory":dir.path(),"text":"","url":"https://example.invalid"})).is_err());
    for n in 0..30 {
        req("note_save", dir.path(), &format!("Элемент {n}")).unwrap();
    }
    assert_eq!(search(dir.path(), "").as_array().unwrap().len(), 30);
    assert_eq!(req("note_search", dir.path(), "").unwrap()["more"], true);
    assert_eq!(search(dir.path(), "БерЁЗа"), json!([first]));
}

#[test]
fn unreadable_notes_are_preserved_on_save() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("notes.sqlite3");
    let original = b"damaged-notes-fixture";
    std::fs::write(&path, original).unwrap();
    assert!(call(&json!({"op":"note_save","directory":dir.path(),"text":"new"})).is_err());
    assert_eq!(std::fs::read(path).unwrap(), original);
}

#[test]
fn quiet_dictation_and_oversize_audio_do_not_load_a_model() {
    let request = serde_json::to_vec(&json!({
        "op":"dictate", "directory":"/missing-model", "runtime":"/missing-runtime"
    }))
    .unwrap();
    let silence = vec![0; 16000];
    assert_eq!(handle(&request, &silence).unwrap()["text"], "");
    assert!(handle(&request, &vec![0; voice::MAX_SAMPLES + 1]).is_err());
}
