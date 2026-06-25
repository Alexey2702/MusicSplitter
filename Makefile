.PHONY: help venv install install-essentia run browser clean clean-all

PYTHON   ?= python3
VENV     := .venv
BIN      := $(VENV)/bin
PIP      := $(BIN)/pip
PY       := $(BIN)/python

DEPS := torch demucs librosa soundfile tqdm flask pywebview

help: ## Показать список команд
	@grep -E '^[a-zA-Z0-9_-]+:.*##' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

venv: ## Создать виртуальное окружение .venv
	$(PYTHON) -m venv $(VENV)
	@echo "Активируйте: source $(BIN)/activate"

install: venv ## Установить зависимости (создаёт venv при необходимости)
	$(PIP) install --upgrade pip
	$(PIP) install $(DEPS)

install-essentia: ## Установить essentia (macOS, улучшает BPM/key)
	@test -x $(PIP) || (echo "Сначала: make install" && exit 1)
	$(PIP) install essentia

run: ## Запустить приложение (pywebview)
	@test -x $(PY) || (echo "Сначала: make install" && exit 1)
	$(PY) app.py

browser: ## Запустить в системном браузере (без pywebview; обход Bus error)
	@test -x $(PY) || (echo "Сначала: make install" && exit 1)
	$(PY) app.py --browser

clean: ## Удалить кэш Python и файлы анализа
	find . -type d -name __pycache__ -exec rm -rf {} + 2>/dev/null || true
	rm -f .analysis_cache.json .dashboard_activity.json

clean-all: clean ## Удалить всё, включая .venv
	rm -rf $(VENV)
