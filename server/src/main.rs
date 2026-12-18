use anyhow::Result;
use std::sync::Arc;
use xdcstore::{AppState, config, db, router};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let cfg = config::Config::from_env()?;
    if cfg.reviewer_token.as_ref().is_some_and(|t| t.len() < 32) {
        tracing::warn!(
            "XDCSTORE_REVIEWER_TOKEN is short; failed logins are only limited per client, so use a long random token (openssl rand -hex 24)"
        );
    }
    let forge = config::forge_from_env()?;
    std::fs::create_dir_all(&cfg.data_dir)?;
    let db = db::Db::open(&cfg.data_dir.join("xdcstore.sqlite"))?;
    let listen = cfg.listen.clone();
    tracing::info!("forge: {}, data: {}", forge.name(), cfg.data_dir.display());
    let state = Arc::new(AppState {
        cfg,
        db,
        forge,
        caps: Default::default(),
        limits: Default::default(),
    });
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    tracing::info!("listening on http://{listen}");
    axum::serve(
        listener,
        router(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
