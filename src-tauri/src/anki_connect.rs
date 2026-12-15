//! One AnkiConnect attempt. Only an explicit collection-busy response is retryable.
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::time::Duration;

pub const BUSY: &str = "A collection operation is active.";

pub fn normalize_api_key(api_key: Option<&str>) -> Option<&str> {
    api_key.map(str::trim).filter(|s| !s.is_empty())
}

pub fn request_body(action: &str, mut params: Value, api_key: Option<&str>) -> Value {
    let key = normalize_api_key(api_key);
    if action == "multi" {
        if let (Some(k), Some(actions)) = (
            key,
            params.get_mut("actions").and_then(Value::as_array_mut),
        ) {
            for entry in actions {
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("key".into(), json!(k));
                }
            }
        }
    }
    let mut body = json!({"version":6, "action":action, "params":params});
    if let Some(k) = key {
        body["key"] = json!(k);
    }
    body
}

pub struct Collection<'a> {
    pub client: &'a reqwest::Client,
    pub url: &'a reqwest::Url,
    pub api_key: Option<&'a str>,
}

impl Collection<'_> {
    pub async fn call<T: Send + 'static>(
        &self,
        action: &str,
        params: Value,
        parse: impl FnOnce(&RawValue) -> Result<T, String> + Clone + Send + 'static,
    ) -> Result<T, String> {
        let body = request_body(action, params, self.api_key);
        let mut delay = 1;
        loop {
            if let Some(reply) = attempt(self.client, self.url, &body, parse.clone()).await? {
                return Ok(reply);
            }
            tokio::time::sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(5);
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply<'a> {
    #[serde(borrow)]
    result: &'a RawValue,
    error: Value,
}

pub async fn attempt<T: Send + 'static>(
    client: &reqwest::Client,
    url: &reqwest::Url,
    body: &Value,
    parse: impl FnOnce(&RawValue) -> Result<T, String> + Send + 'static,
) -> Result<Option<T>, String> {
    let bytes = client
        .post(url.clone())
        .json(body)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| e.without_url().to_string())?
        .bytes()
        .await
        .map_err(|e| e.without_url().to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let reply: Reply = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if reply.error == BUSY {
            return Ok(None);
        }
        if !reply.error.is_null() {
            return Err(reply
                .error
                .as_str()
                .unwrap_or("AnkiConnect rejected request")
                .to_owned());
        }
        parse(reply.result).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_body_omits_blank_key_and_includes_trimmed_key() {
        assert_eq!(
            request_body("version", json!({}), None),
            json!({"version": 6, "action": "version", "params": {}})
        );
        assert_eq!(
            request_body("version", json!({}), Some("   ")),
            json!({"version": 6, "action": "version", "params": {}})
        );
        assert_eq!(
            request_body("version", json!({}), Some("  my-key  ")),
            json!({"version": 6, "action": "version", "params": {}, "key": "my-key"})
        );
    }

    #[test]
    fn request_body_propagates_api_key_into_multi_subactions() {
        let body = request_body(
            "multi",
            json!({
                "actions": [
                    {"action": "deckNames", "version": 6, "params": {}},
                    {"action": "modelNames", "version": 6, "params": {}}
                ]
            }),
            Some("secret-key"),
        );
        assert_eq!(body["key"], "secret-key");
        assert_eq!(body["params"]["actions"][0]["key"], "secret-key");
        assert_eq!(body["params"]["actions"][1]["key"], "secret-key");
    }
}
