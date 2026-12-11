//! Loopback-only HTTP migration boundary. Legacy service remains the API implementation.
use axum::{body::Body, extract::{Request, State}, http::{header, HeaderMap, HeaderValue, StatusCode}, response::{IntoResponse, Response}, Router};
use std::future::IntoFuture;
use std::net::{Ipv4Addr, SocketAddr};
use std::process::Stdio;

#[derive(Clone)]
struct App {
    client: reqwest::Client,
    public: String,
    upstream: String,
}

fn hop(name: &str) -> bool {
    matches!(name, "connection" | "keep-alive" | "proxy-authenticate" |
        "proxy-authorization" | "te" | "trailer" | "transfer-encoding" | "upgrade")
}
fn copy_headers(from: &HeaderMap, to: &mut HeaderMap) {
    for (key, value) in from {
        if !hop(key.as_str()) && key != header::HOST {
            to.append(key.clone(), value.clone());
        }
    }
}
async fn proxy(State(app): State<App>, req: Request) -> Response {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok());
    if host != Some(app.public.as_str()) {
        return (StatusCode::FORBIDDEN, "Invalid host").into_response();
    }
    let expected_origin = format!("http://{}", app.public);
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        if origin.to_str().ok() != Some(expected_origin.as_str()) {
            return (StatusCode::FORBIDDEN, "Invalid origin").into_response();
        }
    }
    let (parts, body) = req.into_parts();
    let path = parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    if !path.starts_with('/') || path.starts_with("//") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let mut headers = HeaderMap::new();
    copy_headers(&parts.headers, &mut headers);
    headers.remove(header::ORIGIN);
    if parts.headers.contains_key(header::ORIGIN) {
        headers.insert(header::ORIGIN, HeaderValue::from_str(&format!("http://{}", app.upstream)).unwrap());
    }
    let url = format!("http://{}{}", app.upstream, path);
    let result = app.client.request(parts.method, url).headers(headers)
        .body(reqwest::Body::wrap_stream(body.into_data_stream())).send().await;
    match result {
        Ok(upstream) => {
            let status = upstream.status();
            let mut headers = HeaderMap::new();
            copy_headers(upstream.headers(), &mut headers);
            let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
            *response.status_mut() = status;
            *response.headers_mut() = headers;
            response
        }
        Err(_) => (StatusCode::BAD_GATEWAY, "Legacy service unavailable").into_response(),
    }
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("STUDIO_CORE_PORT").unwrap_or_else(|_| "4173".into()).parse()?;
    let upstream_port: u16 = std::env::var("STUDIO_LEGACY_PORT").unwrap_or_else(|_| "4174".into()).parse()?;
    if port == upstream_port || port == 0 || upstream_port == 0 { return Err("Invalid ports".into()); }
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await?;
    let upstream_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, upstream_port));
    // Refuse to attach to an unrelated existing service.
    let guard = std::net::TcpListener::bind(upstream_addr)?;
    drop(guard);
    let mut legacy = tokio::process::Command::new("node").arg("src/web-server.js")
        .env("PORT", upstream_port.to_string()).stdin(Stdio::null())
        .kill_on_drop(true).spawn()?;
    let app = App {
        client: reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?,
        public: format!("127.0.0.1:{port}"), upstream: format!("127.0.0.1:{upstream_port}"),
    };
    let router = Router::new().fallback(proxy).with_state(app);
    println!("Rust gateway: http://127.0.0.1:{port}");
    tokio::select! {
        result = axum::serve(listener, router).into_future() => { result?; }
        result = legacy.wait() => { return Err(format!("Legacy service exited: {}", result?).into()); }
        result = tokio::signal::ctrl_c() => { result?; }
    }
    legacy.kill().await.ok();
    Ok(())
}
