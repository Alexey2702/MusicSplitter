"""Hot Cues и подбор совместимых треков (Camelot + BPM)."""
import os
from collections import defaultdict

import librosa
import numpy as np

AUDIO_EXTS = {'.mp3', '.wav', '.flac', '.aiff', '.aif', '.m4a', '.ogg', '.opus'}

CAMELOT_ORDER = [
    '1A', '2A', '3A', '4A', '5A', '6A', '7A', '8A', '9A', '10A', '11A', '12A',
    '1B', '2B', '3B', '4B', '5B', '6B', '7B', '8B', '9B', '10B', '11B', '12B',
]


def compatible_camelot_codes(camelot: str) -> set:
    """Гармонически совместимые коды Camelot (same, ±1, relative)."""
    if not camelot or camelot == '?' or len(camelot) < 2:
        return set()
    try:
        num = int(camelot[:-1])
        letter = camelot[-1].upper()
    except ValueError:
        return set()
    if letter not in ('A', 'B') or not 1 <= num <= 12:
        return set()
    codes = {f'{num}{letter}'}
    for d in (-1, 1):
        n = ((num - 1 + d) % 12) + 1
        codes.add(f'{n}{letter}')
    other = 'B' if letter == 'A' else 'A'
    codes.add(f'{num}{other}')
    return codes


def _label_section(time_s: float, duration: float, energy_norm: float) -> str:
    if time_s < duration * 0.08:
        return 'Intro'
    if time_s > duration * 0.92:
        return 'Outro'
    if energy_norm > 0.72:
        return 'Drop'
    if energy_norm < 0.35:
        return 'Break'
    if energy_norm > 0.55:
        return 'Build'
    return 'Verse'


def _estimate_beats(y, sr):
    """BPM, все удары и downbeats (фаза 4/4)."""
    onset_env = librosa.onset.onset_strength(y=y, sr=sr, aggregate=np.median)
    tempo, beat_frames = librosa.beat.beat_track(
        onset_envelope=onset_env, sr=sr, units='frames', tightness=100
    )
    bpm = float(np.atleast_1d(tempo)[0])
    if bpm <= 0 or np.isnan(bpm):
        bpm = 120.0
    beat_times = librosa.frames_to_time(beat_frames, sr=sr)

    if len(beat_times) < 4:
        return bpm, beat_times, beat_times

    # Фаза downbeat: какой offset (0..3) даёт максимум onset на «первых» ударах такта
    best_off, best_score = 0, -1.0
    for off in range(4):
        db = beat_times[off::4]
        if len(db) < 2:
            continue
        idx = np.searchsorted(
            librosa.frames_to_time(np.arange(len(onset_env)), sr=sr), db
        )
        idx = np.clip(idx, 0, len(onset_env) - 1)
        score = float(np.mean(onset_env[idx]))
        if score > best_score:
            best_score, best_off = score, off

    downbeat_times = beat_times[best_off::4]
    return bpm, beat_times, downbeat_times


def _snap_downbeat(t, downbeat_times, beat_times, max_shift=0.35):
    """Привязка к ближайшему downbeat (или beat)."""
    pool = downbeat_times if len(downbeat_times) else beat_times
    if len(pool) == 0:
        return float(t)
    idx = int(np.argmin(np.abs(pool - t)))
    snapped = float(pool[idx])
    if len(beat_times) > 1:
        diffs = np.diff(beat_times[: min(64, len(beat_times))])
        diffs = diffs[diffs > 0.02]
        beat_period = float(np.median(diffs)) if len(diffs) else 60.0 / 120.0
    else:
        beat_period = 60.0 / 120.0
    if abs(snapped - t) <= beat_period * 4 * max_shift:
        return snapped
    return float(t)


def _structural_candidates(y, sr, duration, downbeat_times, beat_times, rms, rms_times):
    """Границы секций и энергетические переходы."""
    candidates = []
    rms_max = float(np.max(rms)) or 1.0
    rms_n = rms / rms_max

    def energy_at(t):
        idx = int(np.argmin(np.abs(rms_times - t)))
        return float(rms_n[idx])

    # Сегментация по хроме / MFCC
    hop = 512
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop)
    n_seg = max(5, min(12, int(duration / 35) + 2))
    try:
        bounds = librosa.segment.agglomerative(chroma, k=n_seg)
        bound_times = librosa.frames_to_time(bounds, sr=sr, hop_length=hop)
    except Exception:
        bound_times = []

    for t in bound_times:
        if t < 2.0 or t > duration - 3.0:
            continue
        e = energy_at(t)
        candidates.append({
            'time': float(t),
            'label': _label_section(t, duration, e),
            'type': 'section',
            'score': 2.0 + e * 0.5,
        })

    # Пики novelty (смена секции)
    novelty = librosa.onset.onset_strength(y=y, sr=sr, aggregate=np.median)
    novelty_diff = np.abs(np.diff(novelty))
    n_times = librosa.frames_to_time(np.arange(len(novelty_diff)), sr=sr)
    try:
        peaks = librosa.util.peak_pick(
            novelty_diff, pre_max=8, post_max=8,
            pre_avg=24, post_avg=24, delta=0.05, wait=12,
        )
    except Exception:
        peaks = []

    for p in peaks:
        t = float(n_times[p])
        if t < 4.0 or t > duration - 5.0:
            continue
        e = energy_at(t)
        candidates.append({
            'time': t,
            'label': _label_section(t, duration, e),
            'type': 'section',
            'score': 1.8 + float(novelty_diff[p]),
        })

    # Крупные скачки RMS — Drop / Break
    rms_diff = np.diff(rms_n)
    for sign, label, boost in ((1, 'Drop', 2.5), (-1, 'Break', 2.3)):
        idxs = librosa.util.peak_pick(
            sign * rms_diff, pre_max=12, post_max=12,
            pre_avg=30, post_avg=30, delta=0.02, wait=20,
        ) if len(rms_diff) > 60 else []
        for p in idxs:
            t = float(rms_times[p + 1])
            if t < 8.0 or t > duration - 8.0:
                continue
            candidates.append({
                'time': t,
                'label': label,
                'type': 'section',
                'score': boost + float(abs(rms_diff[p])),
            })

    # Фразовые downbeats (каждые 32 доли ≈ 8 тактов) — низкий приоритет
    if len(beat_times) >= 32:
        phrase_step = 32
    elif len(downbeat_times) >= 8:
        phrase_step = 8
    else:
        phrase_step = 4

    pool = downbeat_times if len(downbeat_times) else beat_times
    for i, t in enumerate(pool[::max(1, phrase_step // 4)]):
        if t < 4.0 or t > duration - 4.0:
            continue
        candidates.append({
            'time': float(t),
            'label': 'Downbeat',
            'type': 'downbeat',
            'score': 0.6,
        })

    # Привязка к downbeat
    for c in candidates:
        c['time'] = _snap_downbeat(c['time'], downbeat_times, beat_times)

    return candidates


def _select_spread(candidates, duration, max_cues, min_gap, bpm):
    """
    Выбрать max_cues точек по всей длине трека (не первые N подряд).
    """
    if not candidates:
        return []

    bar_sec = 60.0 / max(bpm, 60)
    # Не раздувать min_gap второй раз — иначе метки слипаются к Intro/Drop и «ломают» шкалу
    min_gap = max(float(min_gap), bar_sec * 6, duration / (max_cues + 3) * 0.45)

    # Дедуп по времени
    by_time = {}
    for c in candidates:
        t = round(c['time'], 2)
        if t not in by_time or c['score'] > by_time[t]['score']:
            by_time[t] = c
    pool = sorted(by_time.values(), key=lambda x: x['time'])

    selected = []

    def can_add(c):
        return all(abs(c['time'] - s['time']) >= min_gap for s in selected)

    def pick_near(target, prefer_labels=None):
        prefer_labels = prefer_labels or ()
        nearby = [c for c in pool if c not in selected and can_add(c)]
        if not nearby:
            return None
        nearby.sort(
            key=lambda c: (
                0 if c['label'] in prefer_labels else 1,
                abs(c['time'] - target),
                -c['score'],
            )
        )
        return nearby[0]

    # Cue 1 — старт (привязанный downbeat)
    start_c = min(pool, key=lambda c: c['time']) if pool else None
    if start_c and start_c['time'] < 2.0:
        selected.append({**start_c, 'label': 'Start', 'time': 0.0 if start_c['time'] < 0.5 else start_c['time']})
    else:
        selected.append({'time': 0.0, 'label': 'Start', 'type': 'section', 'score': 3.0, 'source': 'auto'})

    if max_cues <= 1:
        return selected

    # Якоря: главный Drop, Break, Outro
    mid_pool = [c for c in pool if duration * 0.12 < c['time'] < duration * 0.88]
    for label in ('Drop', 'Break', 'Build'):
        hits = [c for c in mid_pool if c['label'] == label]
        if hits:
            best = max(hits, key=lambda c: c['score'])
            if can_add(best) and best not in selected:
                selected.append(best)

    # Остальные слоты — равномерно по длительности
    n_bins = max_cues - len(selected)
    if n_bins > 0:
        edges = np.linspace(0, duration * 0.97, max_cues + 1)
        for i in range(1, max_cues + 1):
            if len(selected) >= max_cues:
                break
            target = float((edges[i - 1] + edges[i]) / 2)
            if any(abs(target - s['time']) < min_gap * 0.5 for s in selected):
                continue
            c = pick_near(target)
            if c:
                selected.append(c)

    # Outro — последний слот ближе к концу
    if len(selected) < max_cues:
        outro = pick_near(duration * 0.92, prefer_labels=('Outro', 'Break', 'Verse'))
        if outro:
            selected.append({**outro, 'label': 'Outro'})

    selected.sort(key=lambda x: x['time'])
    # Финальный проход: убрать слишком плотные, оставить более высокий score
    trimmed = []
    for c in selected:
        if trimmed and (c['time'] - trimmed[-1]['time']) < min_gap:
            if c['score'] > trimmed[-1]['score']:
                trimmed[-1] = c
            continue
        trimmed.append(c)

    return trimmed[:max_cues]


def detect_hot_cues(path: str, max_cues: int = 8) -> dict:
    """Downbeats + структура → до 8 Hot Cue по всему треку."""
    y, sr = librosa.load(path, sr=44100, mono=True)
    peak = np.max(np.abs(y))
    if peak > 0:
        y = y / peak * 0.9
    duration = float(len(y) / sr)

    bpm, beat_times, downbeat_times = _estimate_beats(y, sr)

    rms = librosa.feature.rms(y=y)[0]
    rms_times = librosa.frames_to_time(np.arange(len(rms)), sr=sr)

    candidates = _structural_candidates(
        y, sr, duration, downbeat_times, beat_times, rms, rms_times,
    )

    bar_sec = 60.0 / max(bpm, 60)
    min_gap = max(bar_sec * 8, duration / (max_cues + 2) * 0.5)

    picked = _select_spread(candidates, duration, max_cues, min_gap, bpm)

    markers = []
    for i, m in enumerate(picked):
        markers.append({
            'id': i + 1,
            'slot': i + 1,
            'time': round(float(m['time']), 3),
            'label': m.get('label', 'Cue'),
            'type': m.get('type', 'section'),
            'source': 'auto',
        })

    return {
        'bpm': round(bpm),
        'duration': round(duration, 2),
        'markers': markers,
    }


def scan_audio_files_flat(root: str, limit: int = 50) -> list:
    """Аудио только в одной папке (без подпапок) — быстрее для подбора микса."""
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        return []
    found = []
    try:
        with os.scandir(root) as it:
            for e in sorted(it, key=lambda x: x.name.lower()):
                if e.name.startswith('.') or not e.is_file():
                    continue
                ext = os.path.splitext(e.name)[1].lower()
                if ext not in AUDIO_EXTS:
                    continue
                found.append({'name': e.name, 'path': e.path})
                if len(found) >= limit:
                    break
    except (PermissionError, OSError):
        pass
    return found


def scan_audio_files(root: str, limit: int = 300) -> list:
    """Список аудиофайлов в каталоге (рекурсивно, с лимитом)."""
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        return []
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith('.')]
        for name in filenames:
            ext = os.path.splitext(name)[1].lower()
            if ext not in AUDIO_EXTS:
                continue
            found.append({
                'name': name,
                'path': os.path.join(dirpath, name),
            })
            if len(found) >= limit:
                return found
    return found


def filter_compatible_tracks(
    reference: dict,
    tracks: list,
    analyze_fn,
    bpm_tolerance_pct: float = 6.0,
    limit: int = 50,
) -> dict:
    """
    reference: {bpm, camelot, path}
    tracks: [{path, name}, ...]
    analyze_fn(path) -> {bpm, camelot, key, ...}
    """
    ref_bpm = reference.get('bpm') or 120
    ref_camelot = reference.get('camelot') or '?'
    compat_keys = compatible_camelot_codes(ref_camelot)
    bpm_lo = ref_bpm * (1 - bpm_tolerance_pct / 100)
    bpm_hi = ref_bpm * (1 + bpm_tolerance_pct / 100)

    results = []
    key_counts = defaultdict(int)

    for tr in tracks:
        if tr['path'] == reference.get('path'):
            continue
        try:
            data = analyze_fn(tr['path'])
        except Exception:
            continue
        if not data or data.get('error'):
            continue
        bpm = data.get('bpm')
        camelot = data.get('camelot', '?')
        if bpm is None:
            continue
        if not (bpm_lo <= bpm <= bpm_hi):
            continue
        if compat_keys and camelot not in compat_keys:
            continue
        match = 'same' if camelot == ref_camelot else (
            'relative' if camelot and ref_camelot and
            camelot[:-1] == ref_camelot[:-1] else 'harmonic'
        )
        key_counts[camelot] += 1
        bpm_diff = round(bpm - ref_bpm, 1)
        results.append({
            'name': tr['name'],
            'path': tr['path'],
            'bpm': bpm,
            'camelot': camelot,
            'key': data.get('key', ''),
            'bpm_diff': bpm_diff,
            'match': match,
            'cached': bool(data.get('cached')),
        })
        if len(results) >= limit:
            break

    results.sort(key=lambda x: (
        0 if x['match'] == 'same' else 1 if x['match'] == 'harmonic' else 2,
        abs(x['bpm_diff']),
    ))

    return {
        'reference': reference,
        'compatible_keys': sorted(compat_keys),
        'bpm_range': [round(bpm_lo, 1), round(bpm_hi, 1)],
        'tracks': results,
        'scanned': len(tracks),
    }
