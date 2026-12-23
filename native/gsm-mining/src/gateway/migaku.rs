//! Local-only HTTP routes for opt-in Migaku Card Creator media delivery.
//! Because these endpoints can write local media files and paste them into a
//! desktop browser window, requests are restricted to loopback peers and
//! same-origin Text Feed requests.
use super::{
    empty_response, json_response, report_http, Bytes, Full, GatewayState, Incoming,
    ReaderEndpoint, StatusCode,
};
use http::{header, HeaderMap, Method, Request, Response};
use http_body_util::{BodyExt, Limited};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc};

const MAX_BODY_BYTES: usize = 64 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Route {
    Create,
    Status,
    Cancel,
    Open,
}

impl Route {
    pub fn parse(path: &str) -> Option<Self> {
        let rest = path.strip_prefix("/api/migaku/media")?;
        if rest.is_empty() {
            return Some(Self::Create);
        }
        let rest = rest.strip_prefix('/')?;
        if let Some((job_id, action)) = rest.split_once('/') {
            if !is_valid_job_id(job_id) {
                return None;
            }
            return match action {
                "cancel" => Some(Self::Cancel),
                "open" => Some(Self::Open),
                _ => None,
            };
        }
        is_valid_job_id(rest).then_some(Self::Status)
    }

    fn is_read(&self) -> bool {
        matches!(self, Self::Status)
    }

    pub async fn serve(
        self,
        state: &GatewayState,
        reader: &Arc<dyn ReaderEndpoint>,
        req: Request<Incoming>,
    ) -> Response<Full<Bytes>> {
        let allow = if self.is_read() {
            "GET, HEAD, OPTIONS"
        } else {
            "POST, OPTIONS"
        };
        let peer_is_loopback = req
            .extensions()
            .get::<SocketAddr>()
            .is_some_and(|peer| peer.ip().is_loopback());
        if !peer_is_loopback {
            return json_response(
                StatusCode::FORBIDDEN,
                &json!({"error": "Migaku media delivery is only available locally."}),
            );
        }

        let builder = report_http::cors(Response::builder(), req.headers())
            .header(header::ALLOW, allow);
        let method = req.method().clone();
        let head = method == Method::HEAD;

        if method == Method::OPTIONS {
            return builder
                .status(StatusCode::OK)
                .body(Full::new(Bytes::new()))
                .unwrap();
        }
        if (self.is_read() && !matches!(method, Method::GET | Method::HEAD))
            || (!self.is_read() && method != Method::POST)
        {
            return builder
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .body(Full::new(Bytes::new()))
                .unwrap();
        }

        if let Err(message) = validate_origin(req.headers(), state.external_port, !self.is_read()) {
            return builder
                .status(StatusCode::FORBIDDEN)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CACHE_CONTROL, "no-store")
                .body(Full::new(Bytes::from(
                    json!({"error": message}).to_string(),
                )))
                .unwrap();
        }

        if method == Method::POST && !is_json_content_type(req.headers()) {
            return builder
                .status(StatusCode::UNSUPPORTED_MEDIA_TYPE)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from(
                    json!({"error": "Expected application/json request body."}).to_string(),
                )))
                .unwrap();
        }

        let path = req.uri().path().to_owned();
        let input = if method == Method::POST {
            let Ok(collected) = Limited::new(req.into_body(), MAX_BODY_BYTES).collect().await
            else {
                return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
            };
            let bytes = collected.to_bytes();
            if bytes.is_empty() {
                json!({})
            } else {
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) if value.is_object() => value,
                    _ => {
                        return builder
                            .status(StatusCode::BAD_REQUEST)
                            .header(header::CONTENT_TYPE, "application/json")
                            .body(Full::new(Bytes::from(
                                json!({"error": "Expected a JSON object body."}).to_string(),
                            )))
                            .unwrap();
                    }
                }
            }
        } else {
            Value::Null
        };

        let Ok(permit) = state.light_slots.clone().acquire_owned().await else {
            return empty_response(StatusCode::SERVICE_UNAVAILABLE);
        };
        let endpoint = reader.clone();
        let result = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let (code, value) = endpoint.query(&path, input);
            (code, value.to_string())
        })
        .await;
        let Ok((code, body)) = result else {
            return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
        };
        builder
            .status(code)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::CONTENT_LENGTH, body.len())
            .body(Full::new(if head { Bytes::new() } else { body.into() }))
            .unwrap()
    }
}

pub(crate) fn is_valid_job_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|mime| {
            let mime = mime.trim().to_ascii_lowercase();
            mime == "application/json"
                || (mime.starts_with("application/") && mime.ends_with("+json"))
        })
}

fn origin_kind(origin: &str, gateway_port: u16) -> Option<OriginKind> {
    let trimmed = origin.trim();
    if [
        format!("http://localhost:{gateway_port}"),
        format!("http://127.0.0.1:{gateway_port}"),
        format!("http://[::1]:{gateway_port}"),
    ]
    .iter()
    .any(|allowed| trimmed.eq_ignore_ascii_case(allowed))
    {
        return Some(OriginKind::SameGateway);
    }
    #[cfg(debug_assertions)]
    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "http://localhost:5174"
            | "http://127.0.0.1:5174"
            | "http://localhost:4173"
            | "http://127.0.0.1:4173"
    ) {
        return Some(OriginKind::DevServer);
    }
    None
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OriginKind {
    SameGateway,
    #[cfg(debug_assertions)]
    DevServer,
}

fn validate_origin(
    headers: &HeaderMap,
    gateway_port: u16,
    require_origin: bool,
) -> Result<(), &'static str> {
    let origin_header = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    let kind = match origin_header {
        Some(origin) => match origin_kind(origin, gateway_port) {
            Some(kind) => Some(kind),
            None => {
                return Err("Open GSM Text Feed locally to use Migaku media delivery.");
            }
        },
        None if require_origin => {
            return Err("Open GSM Text Feed locally to use Migaku media delivery.");
        }
        None => None,
    };

    if let Some(fetch_site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        let allowed = match kind {
            Some(OriginKind::SameGateway) => fetch_site.eq_ignore_ascii_case("same-origin"),
            #[cfg(debug_assertions)]
            Some(OriginKind::DevServer) => {
                fetch_site.eq_ignore_ascii_case("same-origin")
                    || fetch_site.eq_ignore_ascii_case("same-site")
            }
            None => {
                fetch_site.eq_ignore_ascii_case("same-origin")
                    || fetch_site.eq_ignore_ascii_case("none")
            }
        };
        if !allowed {
            return Err("Cross-site requests to Migaku media delivery are blocked.");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_parser_validates_paths_and_job_ids() {
        assert_eq!(Route::parse("/api/migaku/media"), Some(Route::Create));
        assert_eq!(Route::parse("/api/migaku/media/abc123"), Some(Route::Status));
        assert_eq!(
            Route::parse("/api/migaku/media/abc-123_XYZ/cancel"),
            Some(Route::Cancel)
        );
        assert_eq!(
            Route::parse("/api/migaku/media/abc123/open"),
            Some(Route::Open)
        );
        assert_eq!(Route::parse("/api/migaku/media/"), None);
        assert_eq!(Route::parse("/api/migaku/media/../etc"), None);
        assert_eq!(Route::parse("/api/migaku/media/abc123/unknown"), None);
        assert_eq!(Route::parse("/api/migaku/other"), None);
    }

    #[test]
    fn origin_validation_blocks_untrusted_and_cross_site_requests() {
        let mut headers = HeaderMap::new();
        assert!(validate_origin(&headers, 7275, true).is_err());
        assert!(validate_origin(&headers, 7275, false).is_ok());

        headers.insert(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert!(validate_origin(&headers, 7275, true).is_err());
        assert!(validate_origin(&headers, 7275, false).is_err());

        headers.insert(header::ORIGIN, "http://127.0.0.1:7275".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(validate_origin(&headers, 7275, true).is_err());

        headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(validate_origin(&headers, 7275, true).is_ok());
        assert!(validate_origin(&headers, 7275, false).is_ok());

        headers.insert(header::ORIGIN, "http://localhost:7275".parse().unwrap());
        assert!(validate_origin(&headers, 7275, true).is_ok());
    }
}
