from __future__ import annotations

from flask import Flask, jsonify
from flask_sock import Sock

from .config import BASE_INSTRUCTIONS, GPT5_CODEX_INSTRUCTIONS
from .council.debug_routes import council_debug_bp
from .council.result_routes import council_result_bp
from .http import build_cors_headers
from .routes_embeddings import embeddings_bp
from .routes_openai import openai_bp
from .routes_ollama import ollama_bp
from .routes_providers import providers_bp
from .subscription_voice import voice_bp
from .websocket_routes import register_websocket_routes


def create_app(
    verbose: bool = False,
    verbose_obfuscation: bool = False,
    reasoning_effort: str = "medium",
    reasoning_summary: str = "auto",
    reasoning_compat: str = "think-tags",
    fast_mode: bool = False,
    debug_model: str | None = None,
    expose_reasoning_models: bool = False,
    default_web_search: bool = False,
) -> Flask:
    app = Flask(__name__)

    app.config.update(
        VERBOSE=bool(verbose),
        VERBOSE_OBFUSCATION=bool(verbose_obfuscation),
        REASONING_EFFORT=reasoning_effort,
        REASONING_SUMMARY=reasoning_summary,
        REASONING_COMPAT=reasoning_compat,
        FAST_MODE=bool(fast_mode),
        DEBUG_MODEL=debug_model,
        BASE_INSTRUCTIONS=BASE_INSTRUCTIONS,
        GPT5_CODEX_INSTRUCTIONS=GPT5_CODEX_INSTRUCTIONS,
        EXPOSE_REASONING_MODELS=bool(expose_reasoning_models),
        DEFAULT_WEB_SEARCH=bool(default_web_search),
    )

    @app.get("/")
    @app.get("/health")
    def health():
        return jsonify({"status": "ok", "breadboard_subscription_voice": 1})

    @app.after_request
    def _cors(resp):
        for k, v in build_cors_headers().items():
            resp.headers.setdefault(k, v)
        return resp

    # Windows refuses allocations once its commit limit (RAM + page file) is
    # reached, and Python raises MemoryError even for a modest request body.
    # Flask's default answer is an HTML "500 Internal Server Error" page, which
    # tells the agent and the user nothing. 503 with a sentence says what
    # happened and that it is temporary.
    @app.errorhandler(MemoryError)
    def _out_of_memory(_error: MemoryError):
        return jsonify({"error": {
            "message": "The computer ran out of memory, so Breadboard's model gateway couldn't handle this request. Close some heavy apps, then send “continue”.",
            "type": "server_error",
            "code": "out_of_memory",
        }}), 503

    app.register_blueprint(openai_bp)
    app.register_blueprint(embeddings_bp)
    app.register_blueprint(ollama_bp)
    app.register_blueprint(providers_bp)
    app.register_blueprint(voice_bp)
    app.register_blueprint(council_debug_bp)
    app.register_blueprint(council_result_bp)
    sock = Sock(app)
    register_websocket_routes(sock)

    return app
