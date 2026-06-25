import os
import argparse

import webview
import threading
import time
import random
from flask import Flask, request, jsonify, render_template
import json
import shutil
import tempfile

from Main import separate_audio_with_progress, separate_two_stems
from music_analysis import (
    detect_hot_cues,
    scan_audio_files,
    scan_audio_files_flat,
    filter_compatible_tracks,
    CAMELOT_ORDER,
    compatible_camelot_codes,
)
import soundfile as sf
import logging

def _silence_essentia_logs():
    """Убрать сотни строк INFO в терминале при анализе."""
    try:
        import essentia
        if hasattr(essentia, 'log'):
            essentia.log.infoActive = False
            essentia.log.warningActive = False
    except ImportError:
        pass
    logging.getLogger('essentia').setLevel(logging.ERROR)

_silence_essentia_logs()

flask_app = Flask(__name__, template_folder='templates', static_folder='static')

# --- Analysis cache (JSON file-based DB) ---
import threading as _threading

_CACHE_PATH = os.path.join(os.path.dirname(__file__), '.analysis_cache.json')
_cache_lock = _threading.Lock()
# librosa/numpy/essentia при параллельных вызовах из потоков Werkzeug на macOS → SIGBUS
_audio_native_lock = _threading.Lock()
_KEY_STRENGTH_THRESHOLD = 0.75  # re-analyze if confidence below this

_DASH_ACTIVITY_PATH = os.path.join(os.path.dirname(__file__), '.dashboard_activity.json')
_activity_lock = _threading.Lock()
APP_VERSION = '1.0.0'
# Версия статики (CSS/JS) для сброса кэша при изменениях в static/
ASSET_VERSION = 40

_DJ_TIPS = [
    'Пробел в плеере — воспроизведение / пауза; удобно для быстрого превью трека.',
    'Соседние коды Camelot (±1 по кругу) — классика гармоничных переходов.',
    'Переключайте отображение тональности на нижней панели: Camelot ↔ название лада.',
    'Для микса держите BPM соседних треков в пределах ~6% — так меньше «плывёт» ритм.',
    'Hot Cues по downbeat — хорошая база; подправьте время вручную под свой стиль.',
    'Длинные Intro/Outro удобнее стыковать: больше времени на EQ и фильтр.',
]

def _load_cache():
    try:
        with open(_CACHE_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}

def _save_cache(cache):
    with open(_CACHE_PATH, 'w', encoding='utf-8') as f:
        json.dump(cache, f, ensure_ascii=False, indent=2)

def _cache_get(path):
    """Return cached result if valid (file unchanged, key_strength sufficient)."""
    with _cache_lock:
        cache = _load_cache()
        entry = cache.get(path)
        if not entry:
            return None
        # Invalidate if file was modified
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return None
        if abs(entry.get('_mtime', 0) - mtime) > 1:
            return None
        # Re-analyze if key confidence was low
        if entry.get('key_strength', 0) < _KEY_STRENGTH_THRESHOLD:
            return None
        return entry

def _cache_set(path, data):
    with _cache_lock:
        cache = _load_cache()
        try:
            data['_mtime'] = os.path.getmtime(path)
        except OSError:
            pass
        cache[path] = data
        _save_cache(cache)

# --- Хранилище прогресса ---
separation_state = {
    "running": False,
    "progress": 0,
    "stage": "",
    "done": False,
    "error": None,
    "output_dir": None,
    "needs_save": False,
    "stem_temp_pending": False,
    "result": None,
    "mode": None,
}

# --- Маршруты ---

@flask_app.route('/')
def index():
    return render_template('index.html', asset_version=ASSET_VERSION)

@flask_app.route('/favicon.ico')
def favicon():
    return '', 204

@flask_app.route('/api/separate', methods=['POST'])
def separate():
    data = request.get_json(silent=True) or {}
    input_path = data.get('input_path')
    output_dir = data.get('output_dir')   # игнорируется: 2/4 stem пишут во временный каталог
    mode = data.get('mode', '4stem')      # '4stem' или '2stem'

    if not input_path:
        return jsonify({"error": "Файл не указан"}), 400
    if not os.path.isabs(input_path):
        return jsonify({"error": "Нужен полный путь к файлу — выберите через «Выбрать» или перетащите снова"}), 400
    if not os.path.exists(input_path):
        return jsonify({"error": "Файл не найден"}), 400

    if separation_state["running"]:
        return jsonify({"error": "Разделение уже запущено"}), 400

    def run():
        # Удалить прошлый временный каталог стемов (2 или 4 дорожки)
        if separation_state.get("stem_temp_pending"):
            td = separation_state.get("output_dir")
            if td and os.path.isdir(td):
                shutil.rmtree(td, ignore_errors=True)

        separation_state.update({
            "running": True, "progress": 0, "done": False,
            "error": None, "output_dir": output_dir, "mode": mode,
            "result": None, "needs_save": False, "stem_temp_pending": False,
        })
        try:
            if mode == '2stem':
                result = separate_two_stems(input_path, progress_callback=progress_callback)
                if result is None:
                    raise Exception("Ошибка разделения")
                vocals, instrumental, sr = result
                td = tempfile.mkdtemp(prefix='musicai_2stem_')
                vpath = os.path.join(td, 'vocals.wav')
                ipath = os.path.join(td, 'instrumental.wav')
                sf.write(vpath, vocals, sr)
                sf.write(ipath, instrumental, sr)
                separation_state["output_dir"] = td
                separation_state["stem_temp_pending"] = True
                separation_state.update({
                    "running": False, "done": True, "progress": 100,
                    "needs_save": False,
                })
            else:
                td = tempfile.mkdtemp(prefix='musicai_4stem_')
                separate_audio_with_progress(input_path, td, progress_callback=progress_callback)
                separation_state["output_dir"] = td
                separation_state["stem_temp_pending"] = True
                separation_state.update({"running": False, "done": True, "progress": 100,
                                         "needs_save": False})
        except Exception as e:
            separation_state.update({"running": False, "error": str(e), "done": True})

    threading.Thread(target=run, daemon=True).start()
    return jsonify({"status": "started"})


@flask_app.route('/api/save_two_stems', methods=['POST'])
def save_two_stems():
    """Копирует WAV стемов из временной папки в выбранную (2 или 4 дорожки)."""
    data = request.json
    target_dir = data.get('output_dir')

    if not target_dir:
        return jsonify({"error": "Не указана папка"}), 400

    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError as e:
        return jsonify({"error": str(e)}), 400

    if separation_state.get("stem_temp_pending"):
        src = separation_state.get("output_dir")
        if not src or not os.path.isdir(src):
            return jsonify({"error": "Временные файлы недоступны. Запустите разделение снова."}), 400
        mode = separation_state.get("mode") or '2stem'
        if mode == '2stem':
            fnames = ('vocals.wav', 'instrumental.wav')
        else:
            fnames = ('drums.wav', 'bass.wav', 'other.wav', 'vocals.wav')
        for fname in fnames:
            sp = os.path.join(src, fname)
            if os.path.isfile(sp):
                shutil.copy2(sp, os.path.join(target_dir, fname))
        shutil.rmtree(src, ignore_errors=True)
        separation_state["output_dir"] = target_dir
        separation_state["stem_temp_pending"] = False
        separation_state["needs_save"] = False
        separation_state["result"] = None
        return jsonify({"status": "saved", "dir": target_dir})

    result = separation_state.get("result")
    if result is not None:
        try:
            vocals, instrumental, sr = result
            sf.write(os.path.join(target_dir, 'vocals.wav'), vocals, sr)
            sf.write(os.path.join(target_dir, 'instrumental.wav'), instrumental, sr)
            separation_state["output_dir"] = target_dir
            separation_state["needs_save"] = False
            separation_state["result"] = None
            return jsonify({"status": "saved", "dir": target_dir})
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    return jsonify({"error": "Нет данных для сохранения"}), 400

def progress_callback(stage, progress, message=""):
    separation_state["stage"] = stage
    separation_state["progress"] = progress
    separation_state["message"] = message

@flask_app.route('/api/progress')
def get_progress():
    # result содержит numpy arrays — не сериализуемы, исключаем
    safe = {k: v for k, v in separation_state.items() if k != 'result'}
    return jsonify(safe)

@flask_app.route('/api/open_file_dialog')
def open_file_dialog():
    window = webview.active_window()
    result = window.create_file_dialog(
        webview.OPEN_DIALOG,
        allow_multiple=False,
        file_types=('Audio Files (*.mp3;*.wav;*.flac;*.aiff;*.m4a)', 'All files (*.*)')
    )
    if result:
        return jsonify({"path": result[0]})
    return jsonify({"path": None})

@flask_app.route('/api/open_folder_dialog')
def open_folder_dialog():
    window = webview.active_window()
    result = window.create_file_dialog(webview.FOLDER_DIALOG)
    if result:
        return jsonify({"path": result[0]})
    return jsonify({"path": None})

@flask_app.route('/api/open_stem')
def open_stem():
    import subprocess, sys
    path = request.args.get('path')
    if path and os.path.exists(path):
        if sys.platform == 'darwin':
            subprocess.Popen(['open', '-R', path])
        elif sys.platform == 'win32':
            subprocess.Popen(['explorer', '/select,', path])
        else:
            subprocess.Popen(['xdg-open', os.path.dirname(path)])
    return jsonify({"ok": True})

AUDIO_EXTS = {'.mp3', '.wav', '.flac', '.aiff', '.aif', '.m4a', '.ogg', '.opus'}

_STAGED_DIR = os.path.join(tempfile.gettempdir(), 'musicai_staged')
os.makedirs(_STAGED_DIR, exist_ok=True)


@flask_app.route('/api/stage_file', methods=['POST'])
def stage_file():
    """Сохранить файл из drag-and-drop (WKWebView не отдаёт полный путь)."""
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify({'error': 'Нет файла'}), 400
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in AUDIO_EXTS:
        return jsonify({'error': f'Формат не поддерживается: {ext or "?"}'}), 400
    fd, dest = tempfile.mkstemp(suffix=ext, prefix='musicai_', dir=_STAGED_DIR)
    os.close(fd)
    try:
        f.save(dest)
    except Exception as e:
        try:
            os.unlink(dest)
        except OSError:
            pass
        return jsonify({'error': str(e)}), 500
    return jsonify({'path': dest, 'name': os.path.basename(f.filename)})


@flask_app.route('/api/fs/list')
def fs_list():
    path = request.args.get('path', os.path.expanduser('~'))
    try:
        entries = []
        with os.scandir(path) as it:
            for e in sorted(it, key=lambda x: (not x.is_dir(), x.name.lower())):
                if e.name.startswith('.'):
                    continue
                if not e.is_dir():
                    ext = os.path.splitext(e.name)[1].lower()
                    if ext not in AUDIO_EXTS:
                        continue
                try:
                    stat = e.stat()
                    entries.append({
                        'name': e.name,
                        'path': e.path,
                        'is_dir': e.is_dir(),
                        'size': stat.st_size if not e.is_dir() else None,
                        'modified': stat.st_mtime,
                    })
                except PermissionError:
                    pass
        # breadcrumb
        parts = []
        p = path
        while True:
            head, tail = os.path.split(p)
            parts.insert(0, {'name': tail or p, 'path': p})
            if head == p:
                break
            p = head
        return jsonify({'entries': entries, 'path': path, 'breadcrumb': parts})
    except PermissionError:
        return jsonify({'error': 'Нет доступа'}), 403


@flask_app.route('/api/fs/quick_paths')
def fs_quick_paths():
    """Стандартные каталоги для боковой панели (рабочий стол, загрузки и т.д.)."""
    home = os.path.expanduser('~')
    return jsonify({
        'home': home,
        'desktop': os.path.join(home, 'Desktop'),
        'downloads': os.path.join(home, 'Downloads'),
        'music': os.path.join(home, 'Music'),
        'documents': os.path.join(home, 'Documents'),
    })


@flask_app.route('/api/fs/volumes')
def fs_volumes():
    """Смонтированные тома (флешки, внешние диски) — macOS /Volumes."""
    out = []
    vol_root = '/Volumes'
    if os.path.isdir(vol_root):
        try:
            for name in sorted(os.listdir(vol_root)):
                if name.startswith('.'):
                    continue
                p = os.path.join(vol_root, name)
                if os.path.isdir(p):
                    out.append({'name': name, 'path': p})
        except PermissionError:
            pass
    return jsonify({'entries': out})


@flask_app.route('/api/bpm_scan')
def api_bpm_scan():
    """Аудио в одной папке (без подпапок) — для режима BPM & Key."""
    raw = request.args.get('path', '')
    if not raw:
        return jsonify({'error': 'Укажите path'}), 400
    path = os.path.abspath(os.path.expanduser(raw))
    if not os.path.isdir(path):
        return jsonify({'error': 'Не папка'}), 404
    try:
        limit = int(request.args.get('limit', 250))
    except ValueError:
        limit = 250
    limit = max(1, min(500, limit))
    out = []
    try:
        with os.scandir(path) as it:
            for e in sorted(it, key=lambda x: x.name.lower()):
                if e.name.startswith('.') or not e.is_file():
                    continue
                ext = os.path.splitext(e.name)[1].lower()
                if ext not in AUDIO_EXTS:
                    continue
                try:
                    st = e.stat()
                    out.append({
                        'name': e.name,
                        'path': e.path,
                        'size': st.st_size,
                        'modified': st.st_mtime,
                    })
                except OSError:
                    continue
                if len(out) >= limit:
                    break
    except PermissionError:
        return jsonify({'error': 'Нет доступа'}), 403
    return jsonify({'root': path, 'files': out})


@flask_app.route('/api/fs/search')
def fs_search():
    query = request.args.get('q', '').lower()
    if not query or len(query) < 2:
        return jsonify({'results': []})
    start = os.path.expanduser('~')
    results = []
    try:
        for root, dirs, files in os.walk(start):
            dirs[:] = [d for d in dirs if not d.startswith('.')]
            if len(results) >= 30:
                break
            for f in files:
                ext = os.path.splitext(f)[1].lower()
                if ext in AUDIO_EXTS and query in f.lower():
                    results.append({'name': f, 'path': os.path.join(root, f)})
                    if len(results) >= 30:
                        break
    except Exception:
        pass
    return jsonify({'results': results})

@flask_app.route('/api/fs/rename', methods=['POST'])
def fs_rename():
    data = request.json
    src, dst_name = data.get('path'), data.get('new_name')
    dst = os.path.join(os.path.dirname(src), dst_name)
    try:
        os.rename(src, dst)
        return jsonify({'ok': True, 'new_path': dst})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@flask_app.route('/api/fs/delete', methods=['POST'])
def fs_delete():
    import shutil
    path = request.json.get('path')
    try:
        if os.path.isdir(path):
            shutil.rmtree(path)
        else:
            os.remove(path)
        return jsonify({'ok': True})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@flask_app.route('/api/fs/mkdir', methods=['POST'])
def fs_mkdir():
    path = request.json.get('path')
    try:
        os.makedirs(path, exist_ok=True)
        return jsonify({'ok': True})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@flask_app.route('/api/stream')
def stream_audio():
    import mimetypes
    from flask import send_file, Response
    path = request.args.get('path')
    if not path or not os.path.exists(path):
        return jsonify({"error": "Файл не найден"}), 404

    mime = mimetypes.guess_type(path)[0] or 'audio/mpeg'
    file_size = os.path.getsize(path)
    range_header = request.headers.get('Range')

    if range_header:
        # Parse Range: bytes=start-end
        byte_range = range_header.replace('bytes=', '').strip()
        parts = byte_range.split('-')
        start = int(parts[0]) if parts[0] else 0
        end   = int(parts[1]) if parts[1] else file_size - 1
        end   = min(end, file_size - 1)
        length = end - start + 1

        with open(path, 'rb') as f:
            f.seek(start)
            data = f.read(length)

        resp = Response(data, 206, mimetype=mime, direct_passthrough=True)
        resp.headers['Content-Range']  = f'bytes {start}-{end}/{file_size}'
        resp.headers['Accept-Ranges']  = 'bytes'
        resp.headers['Content-Length'] = str(length)
        return resp

    # Full file with Accept-Ranges header so browser can seek
    resp = send_file(path, mimetype=mime, conditional=True)
    resp.headers['Accept-Ranges'] = 'bytes'
    return resp

@flask_app.route('/api/fs/quickloc')
def fs_quickloc():
    loc = request.args.get('loc', 'home')
    home = os.path.expanduser('~')
    paths = {
        'home':      home,
        'desktop':   os.path.join(home, 'Desktop'),
        'downloads': os.path.join(home, 'Downloads'),
        'documents': os.path.join(home, 'Documents'),
        'music':     os.path.join(home, 'Music'),
    }
    path = paths.get(loc, home)
    if not os.path.exists(path):
        path = home
    return jsonify({'path': path})

CAMELOT_MAP = {
    # Minor (A)
    'abm': '1A', 'g#m': '1A',
    'ebm': '2A', 'd#m': '2A',
    'bbm': '3A', 'a#m': '3A',
    'fm':  '4A',
    'cm':  '5A',
    'gm':  '6A',
    'dm':  '7A',
    'am':  '8A',
    'em':  '9A',
    'bm':  '10A',
    'f#m': '11A', 'gbm': '11A',
    'dbm': '12A', 'c#m': '12A',
    # Major (B)
    'b':   '1B',
    'f#':  '2B', 'gb':  '2B',
    'db':  '3B', 'c#':  '3B',
    'ab':  '4B', 'g#':  '4B',
    'eb':  '5B', 'd#':  '5B',
    'bb':  '6B', 'a#':  '6B',
    'f':   '7B',
    'c':   '8B',
    'g':   '9B',
    'd':   '10B',
    'a':   '11B',
    'e':   '12B',
}

def _to_camelot(key_note, scale):
    raw = key_note.strip().lower()
    suffix = 'm' if scale == 'minor' else ''
    lookup = raw + suffix
    return CAMELOT_MAP.get(lookup, '?')


def _mood_tags(key_note, scale, energy_pct, bpm):
    """Лёгкая эвристика настроения без ML (по энергии RMS, ладу, BPM)."""
    tags = []
    e = energy_pct if energy_pct is not None else 50
    bp = float(bpm) if bpm else 120.0
    if e >= 68:
        tags.append('Intense')
    elif e <= 26:
        tags.append('Minimal')
    else:
        tags.append('Balanced')
    if scale == 'minor':
        tags.append('Dark' if bp > 124 else 'Melodic')
    else:
        tags.append('Bright')
    if bp >= 138:
        tags.append('Aggressive')
    elif bp < 116:
        tags.append('Laid-back')
    return tags[:5]


def _enrich_analysis_result(path, result):
    """Дополняет кэшированные записи: длительность, шкала энергии, mood."""
    import librosa
    out = dict(result)
    if not out.get('duration'):
        try:
            with _audio_native_lock:
                out['duration'] = float(librosa.get_duration(path=path))
        except Exception:
            out['duration'] = 0.0
    e = out.get('energy')
    if out.get('energy_level') is None and e is not None:
        out['energy_level'] = max(1, min(10, int(round(float(e) / 10.0)) or 1))
    if not out.get('mood_tags'):
        kn = out.get('key_note', 'C')
        sc = out.get('mode', 'major')
        out['mood_tags'] = _mood_tags(kn, sc, e, out.get('bpm', 120))
    return out


def _analyze_path(path, fast=False):
    """Анализ BPM/Key; использует кэш. fast=True — ~3–5× быстрее (пакетный режим)."""
    import librosa
    import numpy as np
    from collections import defaultdict
    try:
        import essentia.standard as es
        HAS_ESSENTIA = True
    except ImportError:
        HAS_ESSENTIA = False

    cached = _cache_get(path)
    if cached:
        out = {k: v for k, v in cached.items() if not k.startswith('_')}
        out['cached'] = True
        return out

    with _audio_native_lock:
        cached = _cache_get(path)
        if cached:
            out = {k: v for k, v in cached.items() if not k.startswith('_')}
            out['cached'] = True
            return out

        sr = 22050 if fast else 44100
        y, sr = librosa.load(path, sr=sr, mono=True, duration=75 if fast else None)
        peak = np.max(np.abs(y))
        if peak > 0:
            y = y / peak * 0.9

        total = len(y)
        if fast:
            mid = total // 2
            half = int(30 * sr)
            y_mid = y[max(0, mid - half): min(total, mid + half)]
        else:
            start = int(total * 0.20)
            end   = int(total * 0.80)
            y_mid = y[start:end]
        audio = y_mid.astype(np.float32)

        if fast and HAS_ESSENTIA:
            bpm = round(float(es.PercivalBpmEstimator(sampleRate=sr)(audio)))
            if bpm < 60 or bpm > 200:
                onset_env = librosa.onset.onset_strength(y=y_mid, sr=sr)
                bpm = round(float(np.atleast_1d(librosa.feature.tempo(onset_envelope=onset_env, sr=sr))[0]))
            key_note, scale, strength = es.KeyExtractor(profileType='edma', sampleRate=sr)(audio)
            strength = float(strength)
        elif fast:
            onset_env = librosa.onset.onset_strength(y=y_mid, sr=sr)
            bpm = round(float(np.atleast_1d(librosa.feature.tempo(onset_envelope=onset_env, sr=sr))[0]))
            chroma = librosa.feature.chroma_cqt(y=y_mid, sr=sr)
            chroma_mean = chroma.mean(axis=1)
            notes = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']
            major_profile = np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88])
            minor_profile = np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17])
            best_score, key_note, scale, strength = -1, 'C', 'major', 0.0
            for i in range(12):
                for prof, sc_name in ((major_profile, 'major'), (minor_profile, 'minor')):
                    s = float(np.corrcoef(np.roll(prof, i), chroma_mean)[0, 1])
                    if s > best_score:
                        best_score, key_note, scale, strength = s, notes[i], sc_name, s
        else:
            y_perc = librosa.effects.percussive(y_mid, margin=3.0)
            onset_env = librosa.onset.onset_strength(y=y_perc, sr=sr, aggregate=np.median)
            tempo_lr = librosa.feature.tempo(onset_envelope=onset_env, sr=sr)
            bpm_l = float(np.atleast_1d(tempo_lr)[0])

            if HAS_ESSENTIA:
                rhythm = es.RhythmExtractor2013(method='multifeature')
                bpm_e, _, _, _, bpm_candidates = rhythm(audio)
                bpm_e = float(bpm_e)
                bpm_p = float(es.PercivalBpmEstimator(sampleRate=sr)(audio))
                candidates = [bpm_e, bpm_p, bpm_l]
                if bpm_candidates is not None and len(bpm_candidates) > 0:
                    candidates += [float(b) for b in bpm_candidates[:4]]
                raw_ref = (bpm_e + bpm_p) / 2
            else:
                candidates = [bpm_l]
                raw_ref = bpm_l

            expanded = []
            for b in candidates:
                if b > 0:
                    expanded.extend([b, b * 2, b / 2])
            expanded = [b for b in expanded if 60 <= b <= 200]

            def score(bpm_val):
                return sum(1 for b in expanded if abs(b - bpm_val) / bpm_val < 0.02)

            best_bpm = max(expanded, key=score) if expanded else raw_ref
            harmonic_alts = [b for b in [best_bpm, best_bpm * 2, best_bpm / 2] if 60 <= b <= 200]
            top_score = score(best_bpm)
            candidates_final = [b for b in harmonic_alts if score(b) >= top_score - 1]
            best_bpm = min(candidates_final, key=lambda b: abs(b - raw_ref))
            bpm = round(best_bpm)

            if HAS_ESSENTIA:
                key_results = []
                for profile in ['temperley', 'krumhansl', 'edma', 'bgate']:
                    kn, sc, st = es.KeyExtractor(profileType=profile, sampleRate=sr)(audio)
                    key_results.append((kn, sc, float(st)))
                y_harm = librosa.effects.harmonic(y_mid, margin=4.0).astype(np.float32)
                for profile in ('temperley', 'edma'):
                    kn, sc, st = es.KeyExtractor(profileType=profile, sampleRate=sr)(y_harm)
                    key_results.append((kn, sc, float(st) * 1.2))
            else:
                chroma = librosa.feature.chroma_cqt(y=y_mid, sr=sr)
                chroma_mean = chroma.mean(axis=1)
                notes = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']
                major_profile = np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88])
                minor_profile = np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17])
                key_results = []
                for i in range(12):
                    maj = float(np.corrcoef(np.roll(major_profile, i), chroma_mean)[0, 1])
                    mn = float(np.corrcoef(np.roll(minor_profile, i), chroma_mean)[0, 1])
                    key_results.append((notes[i], 'major', max(0, maj)))
                    key_results.append((notes[i], 'minor', max(0, mn)))

            vote_scores = defaultdict(float)
            for kn, sc, st in key_results:
                vote_scores[(kn, sc)] += st
            best_key = max(vote_scores, key=vote_scores.__getitem__)
            key_note, scale = best_key
            strength = vote_scores[best_key] / len(key_results)

        scale_ru = {'major': 'мажор', 'minor': 'минор'}.get(scale, scale)
        key_str = f'{key_note} {scale_ru}'
        rms = librosa.feature.rms(y=y_mid)[0]
        energy_pct = min(100, int(np.percentile(rms, 95) * 2000))

        try:
            duration_s = float(librosa.get_duration(path=path))
        except Exception:
            duration_s = 0.0

        energy_level = max(1, min(10, int(round(energy_pct / 10.0)) or 1))
        mood_tags = _mood_tags(key_note, scale, energy_pct, bpm)

        result = {
            'bpm': round(bpm),
            'key': key_str,
            'key_note': key_note,
            'mode': scale,
            'key_strength': round(float(strength), 2),
            'energy': energy_pct,
            'energy_level': energy_level,
            'mood_tags': mood_tags,
            'duration': duration_s,
            'camelot': _to_camelot(key_note, scale),
        }
        _cache_set(path, result)
        return result


@flask_app.route('/api/analyze')
def analyze_track():
    path = request.args.get('path')
    if not path or not os.path.exists(path):
        return jsonify({'error': 'Файл не найден'}), 404
    cached = _cache_get(path)
    if cached:
        result = {k: v for k, v in cached.items() if not k.startswith('_')}
        result['cached'] = True
        result = _enrich_analysis_result(path, result)
        return jsonify(result)
    fast = request.args.get('fast', '0') in ('1', 'true', 'yes')
    try:
        result = _analyze_path(path, fast=fast)
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@flask_app.route('/api/waveform_peaks')
def api_waveform_peaks():
    """Облегчённая огибающая для превью (короткий фрагмент, один поток librosa)."""
    path = request.args.get('path')
    if not path or not os.path.exists(path):
        return jsonify({'error': 'Файл не найден'}), 404
    try:
        n = int(request.args.get('n', 200))
    except ValueError:
        n = 200
    n = max(48, min(512, n))
    try:
        import librosa
        import numpy as np
        with _audio_native_lock:
            # Короткий даунсэмпл — меньше памяти и времени; без второго прохода get_duration
            y, sr = librosa.load(path, sr=8000, mono=True, duration=90)
            hop = max(1, len(y) // n)
            peaks = []
            for i in range(n):
                chunk = y[i * hop:(i + 1) * hop]
                peaks.append(float(np.max(np.abs(chunk))) if len(chunk) else 0.0)
            mx = max(peaks) or 1.0
            peaks = [round(p / mx, 4) for p in peaks]
            dur = float(len(y)) / float(sr) if sr else 0.0
        return jsonify({'peaks': peaks, 'duration': dur, 'preview_sec': dur})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@flask_app.route('/api/analyze_cached', methods=['POST'])
def analyze_cached_batch():
    """Вернуть уже закэшированный анализ для списка путей (без пересчёта)."""
    data = request.get_json(silent=True) or {}
    paths = data.get('paths') or []
    out = {}
    for path in paths:
        if not path or not os.path.exists(path):
            continue
        cached = _cache_get(path)
        if cached:
            entry = {k: v for k, v in cached.items() if not k.startswith('_')}
            out[path] = _enrich_analysis_result(path, entry)
    return jsonify(out)


@flask_app.route('/api/hot_cues')
def api_hot_cues():
    path = request.args.get('path')
    if not path or not os.path.exists(path):
        return jsonify({'error': 'Файл не найден'}), 404
    try:
        with _audio_native_lock:
            data = detect_hot_cues(path)
        cached = _cache_get(path)
        if cached and cached.get('bpm'):
            data['bpm'] = cached['bpm']
        return jsonify(data)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@flask_app.route('/api/compatible')
def api_compatible():
    path = request.args.get('path')
    if not path or not os.path.exists(path):
        return jsonify({'error': 'Файл не найден'}), 404

    root = request.args.get('root') or os.path.dirname(path)
    try:
        bpm_tol = float(request.args.get('bpm_pct', 6))
    except ValueError:
        bpm_tol = 6.0

    try:
        ref = _analyze_path(path, fast=True)
        ref['path'] = path
        ref['name'] = os.path.basename(path)
        try:
            scan_limit = min(80, int(request.args.get('limit', 50)))
        except ValueError:
            scan_limit = 50
        tracks = scan_audio_files_flat(root, limit=scan_limit)

        def analyze_fn(p):
            try:
                return _analyze_path(p, fast=True)
            except Exception:
                return None

        out = filter_compatible_tracks(
            ref, tracks, analyze_fn,
            bpm_tolerance_pct=bpm_tol,
            limit=80,
        )
        out['camelot_wheel'] = CAMELOT_ORDER
        out['reference_camelot'] = ref.get('camelot', '?')
        out['scan_note'] = f'Проверено {out["scanned"]} треков в папке (без подпапок)'
        return jsonify(out)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@flask_app.route('/api/stems_list')
def stems_list():
    output_dir = request.args.get('dir')
    mode = request.args.get('mode', '4stem')
    if not output_dir or not os.path.exists(output_dir):
        return jsonify({"stems": [], "export_pending": False})

    if mode == '2stem':
        expected = ['vocals.wav', 'instrumental.wav']
    else:
        expected = ['drums.wav', 'bass.wav', 'other.wav', 'vocals.wav']

    stems = [f for f in expected if os.path.exists(os.path.join(output_dir, f))]
    norm_out = os.path.normpath(os.path.abspath(output_dir))
    norm_state = os.path.normpath(os.path.abspath(separation_state.get("output_dir") or ''))
    export_pending = (
        separation_state.get("stem_temp_pending")
        and norm_state == norm_out
    )
    return jsonify({"stems": stems, "dir": output_dir, "export_pending": export_pending})


@flask_app.route('/api/download_file')
def download_file():
    """Скачивание одного файла как вложение (для дорожек стемов)."""
    from flask import send_file
    path = request.args.get('path')
    if not path or not os.path.isfile(path):
        return jsonify({'error': 'Файл не найден'}), 404
    base = os.path.basename(path)
    return send_file(path, as_attachment=True, download_name=base, conditional=True)


@flask_app.route('/api/stems_zip')
def stems_zip():
    """ZIP всех stem-файлов в указанной папке (только ожидаемые имена)."""
    import io
    import zipfile
    from flask import send_file

    output_dir = request.args.get('dir')
    mode = request.args.get('mode', '4stem')
    if not output_dir or not os.path.isdir(output_dir):
        return jsonify({'error': 'Папка не найдена'}), 400
    if mode == '2stem':
        expected = ['vocals.wav', 'instrumental.wav']
    else:
        expected = ['drums.wav', 'bass.wav', 'other.wav', 'vocals.wav']
    files = [f for f in expected if os.path.isfile(os.path.join(output_dir, f))]
    if not files:
        return jsonify({'error': 'Нет stem-файлов в папке'}), 404
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
        for fname in files:
            full = os.path.join(output_dir, fname)
            zf.write(full, arcname=fname)
    buf.seek(0)
    folder_name = os.path.basename(os.path.normpath(output_dir)) or 'stems'
    safe = ''.join(c if c.isalnum() or c in '-_' else '_' for c in folder_name)[:80]
    return send_file(
        buf,
        mimetype='application/zip',
        as_attachment=True,
        download_name=f'{safe}_stems.zip',
    )


def _load_activity_log():
    try:
        with open(_DASH_ACTIVITY_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_activity_log(items):
    with open(_DASH_ACTIVITY_PATH, 'w', encoding='utf-8') as f:
        json.dump(items[-220:], f, ensure_ascii=False, indent=2)


def _cache_file_size_bytes():
    try:
        return os.path.getsize(_CACHE_PATH)
    except OSError:
        return 0


@flask_app.route('/api/dashboard/activity', methods=['POST'])
def dashboard_log_activity():
    """Лёгкий журнал действий для дашборда (иконки «что делали с треком»)."""
    data = request.get_json(silent=True) or {}
    path = data.get('path')
    action = (data.get('action') or 'analyze').strip()
    if not path or not isinstance(path, str):
        return jsonify({'ok': False, 'error': 'path'}), 400
    if action not in ('analyze', 'stems', 'hotcues', 'files', 'compat'):
        action = 'analyze'
    if not os.path.isabs(path):
        return jsonify({'ok': False, 'error': 'invalid path'}), 400

    row = {'path': path, 'action': action, 't': time.time()}
    with _activity_lock:
        items = _load_activity_log()
        items.append(row)
        _save_activity_log(items)
    return jsonify({'ok': True})


@flask_app.route('/api/dashboard')
def api_dashboard():
    """Сводка для стартового экрана: недавнее, статистика по кэшу, пара для микса."""
    with _cache_lock:
        cache = _load_cache()
    activity = _load_activity_log()

    last_action_by_path = {}
    for row in reversed(activity):
        p = row.get('path')
        if p and p not in last_action_by_path:
            last_action_by_path[p] = row.get('action', 'analyze')

    activity_ts = {}
    for row in activity:
        p = row.get('path')
        if p:
            activity_ts[p] = max(activity_ts.get(p, 0), float(row.get('t') or 0))

    by_path = {}
    for path, entry in cache.items():
        if not path or path.startswith('_'):
            continue
        if not isinstance(entry, dict):
            continue
        try:
            if not os.path.isfile(path):
                continue
        except OSError:
            continue
        mt = float(entry.get('_mtime') or 0)
        ts = max(mt, activity_ts.get(path, 0))
        by_path[path] = {
            'path': path,
            'name': os.path.basename(path),
            'bpm': entry.get('bpm'),
            'key': entry.get('key'),
            'camelot': entry.get('camelot'),
            'ts': ts,
            'mtime': mt,
            'action': last_action_by_path.get(path, 'analyze'),
        }

    ordered = []
    seen = set()
    for row in reversed(activity):
        p = row.get('path')
        if not p or p in seen:
            continue
        try:
            if not os.path.isfile(p):
                continue
        except OSError:
            continue
        seen.add(p)
        ordered.append(p)
    for p, meta in sorted(by_path.items(), key=lambda kv: -kv[1]['ts']):
        if p not in seen:
            seen.add(p)
            ordered.append(p)

    recent = []
    for p in ordered[:12]:
        if p in by_path:
            recent.append(by_path[p])
        else:
            ts = activity_ts.get(p, 0)
            recent.append({
                'path': p,
                'name': os.path.basename(p),
                'bpm': None,
                'key': None,
                'camelot': None,
                'ts': ts,
                'mtime': 0,
                'action': last_action_by_path.get(p, 'files'),
            })

    camelot_hist = {c: 0 for c in CAMELOT_ORDER}
    bpms = []
    bpm_buckets = {'lt100': 0, 'b100_119': 0, 'b120_127': 0, 'b128_139': 0, 'ge140': 0}
    for meta in by_path.values():
        cam = meta.get('camelot')
        if cam and cam != '?' and cam in camelot_hist:
            camelot_hist[cam] += 1
        bpm = meta.get('bpm')
        if bpm is not None:
            try:
                fv = float(bpm)
                bpms.append(fv)
                if fv < 100:
                    bpm_buckets['lt100'] += 1
                elif fv < 120:
                    bpm_buckets['b100_119'] += 1
                elif fv < 128:
                    bpm_buckets['b120_127'] += 1
                elif fv < 140:
                    bpm_buckets['b128_139'] += 1
                else:
                    bpm_buckets['ge140'] += 1
            except (TypeError, ValueError):
                pass

    total = len(by_path)
    avg_bpm = round(sum(bpms) / len(bpms), 1) if bpms else None

    camelot_list = [{'code': c, 'n': camelot_hist[c]} for c in CAMELOT_ORDER]
    mx = max((x['n'] for x in camelot_list), default=0)

    smart_pair = None
    pool = [(meta['path'], meta['name'], meta.get('camelot'), float(meta['bpm']))
            for meta in by_path.values()
            if meta.get('camelot') and meta.get('camelot') != '?' and meta.get('bpm') is not None]
    if len(pool) >= 2:
        random.shuffle(pool)
        for i, (pa, na, ca, ba) in enumerate(pool):
            compat = compatible_camelot_codes(ca)
            for pb, nb, cb, bb in pool[i + 1:]:
                if cb not in compat:
                    continue
                ref = max(ba, bb, 1.0)
                if abs(ba - bb) / ref <= 0.06:
                    smart_pair = {
                        'a': {'path': pa, 'name': na, 'bpm': round(ba), 'camelot': ca},
                        'b': {'path': pb, 'name': nb, 'bpm': round(bb), 'camelot': cb},
                    }
                    break
            if smart_pair:
                break

    tip = _DJ_TIPS[int(time.time()) // 86400 % len(_DJ_TIPS)]
    cache_bytes = _cache_file_size_bytes()

    return jsonify({
        'recent': recent,
        'stats': {
            'total_analyzed': total,
            'avg_bpm': avg_bpm,
            'camelot_max': mx,
            'camelot': camelot_list,
            'bpm_buckets': bpm_buckets,
        },
        'smart_pair': smart_pair,
        'tip': tip,
        'version': APP_VERSION,
        'cache_mb': round(cache_bytes / (1024 * 1024), 2),
    })

# --- Запуск ---

_APP_URL = 'http://127.0.0.1:5050/'

_BOOT_HTML = '''<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"/>
<style>
  html,body{margin:0;height:100%;background:#0a0a0f;color:#f0f0f8;
    font:16px -apple-system,BlinkMacSystemFont,sans-serif}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}
  .spin{width:30px;height:30px;border:3px solid #2a2a3a;border-top-color:#7c5cfc;
    border-radius:50%;animation:r .75s linear infinite}
  @keyframes r{to{transform:rotate(360deg)}}
</style></head>
<body><div class="spin"></div><p>Загрузка MusicAI…</p></body></html>'''

def start_flask():
    print("[Flask] Запуск на порту 5050...")
    try:
        flask_app.run(host='127.0.0.1', port=5050, debug=False, use_reloader=False, threaded=True)
    except Exception as e:
        print(f"[Flask] ОШИБКА: {e}")

def _open_in_browser():
    import webbrowser
    print(f"[App] Открываем в браузере: {_APP_URL}")
    webbrowser.open(_APP_URL)

def _on_webview_start(window):
    """macOS WKWebView: сначала evaluate_js, затем load_url (обход пустого окна)."""
    def _boot():
        time.sleep(0.25)
        try:
            window.evaluate_js('void(0)')
        except Exception as e:
            print(f"[App] evaluate_js: {e}")
        time.sleep(0.1)
        try:
            print("[App] Загрузка интерфейса...")
            window.load_url(_APP_URL)
        except Exception as e:
            print(f"[App] Ошибка load_url: {e}")
        time.sleep(0.6)
        try:
            window.evaluate_js(
                'document.documentElement.style.overflow="hidden";'
                'document.body.style.overflowY="auto";'
                'document.body.style.overflowX="hidden";'
                'document.body.style.webkitOverflowScrolling="touch";'
            )
        except Exception:
            pass
        try:
            window.evaluate_js(
                'if(document.body){document.body.style.opacity="0.999";'
                'requestAnimationFrame(()=>{document.body.style.opacity="1"})}'
            )
        except Exception:
            pass

    threading.Thread(target=_boot, daemon=True).start()

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='MusicAI desktop app')
    parser.add_argument(
        '--browser', action='store_true',
        help='Открыть интерфейс в системном браузере (без pywebview)',
    )
    args = parser.parse_args()

    print("[App] Старт приложения")
    t = threading.Thread(target=start_flask, daemon=True)
    t.start()

    print("[App] Ждём Flask...")
    time.sleep(2)

    import urllib.request
    try:
        urllib.request.urlopen(_APP_URL, timeout=5)
        print("[App] Flask отвечает")
    except Exception as e:
        print(f"[App] Flask НЕ отвечает: {e}")
        raise SystemExit(1)

    if args.browser:
        _open_in_browser()
        print("[App] Сервер работает. Ctrl+C для выхода.")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            print("\n[App] Выход")
        raise SystemExit(0)

    print("[App] Создаём окно pywebview")
    debug = os.environ.get('MUSICAI_DEBUG', '').lower() in ('1', 'true', 'yes')
    try:
        window = webview.create_window(
            'Musician Assistant',
            html=_BOOT_HTML,
            width=1200,
            height=800,
            min_size=(900, 600),
            background_color='#0a0a0f',
        )
        print("[App] Запускаем webview.start()")
        webview.start(_on_webview_start, window, private_mode=False, debug=debug)
        print("[App] webview завершён")
    except Exception as e:
        print(f"[App] ОШИБКА webview: {e}")
        print(f"[App] Попробуйте: python app.py --browser")
