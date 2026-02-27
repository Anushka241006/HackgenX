import os
import secrets
import math
import re
import smtplib
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage

from flask import Flask, jsonify, request
from flask_cors import CORS
from pymongo import MongoClient
from pymongo.errors import DuplicateKeyError, OperationFailure
from werkzeug.security import check_password_hash, generate_password_hash


TOKEN_TTL_HOURS = 24
DEFAULT_CITY_CENTER = {"name": "Amravati", "lat": 20.9374, "lng": 77.7796, "zoom": 13}
GEOFENCE_RADIUS_BY_PRIORITY = {"Critical": 220, "High": 170, "Medium": 130}
AUTO_ASSIGN_NEARBY_DISTANCE_M = 650
WORKER_ZONE_DETECT_RADIUS_M = 1200
AI_HISTORY_POINTS = 25  # 12 hours with 30-minute cadence + current point
AI_MAX_PREDICT_MIN = 24 * 60
AI_AUTO_ASSIGN_MAX_LOAD = 8
AI_AUTO_ASSIGN_BATCH = 10
AI_AUTO_COMPLETE_MIN_SECONDS = 90
AI_AUTO_COMPLETE_DISTANCE_FACTOR = 0.65
SENSOR_EMPTY_THRESHOLD = 20
ZONES = ("A", "B", "C", "D", "E", "F")
AMRAVATI_ZONE_NAMES = {
    "A": "Rajapeth",
    "B": "Badnera",
    "C": "Camp",
    "D": "Dastur Nagar",
    "E": "Gadge Nagar",
    "F": "Sai Nagar",
}
WORKERS_PER_ZONE = 2
BINS_PER_ZONE = 20
TARGET_TOTAL_BINS = len(ZONES) * BINS_PER_ZONE
LOCAL_TZ = timezone(timedelta(hours=5, minutes=30))
MONGO_URI = os.environ.get("MONGO_URI", "mongodb://localhost:27017")
MONGO_DB_NAME = os.environ.get("MONGO_DB_NAME", "wastetrack")
SMTP_HOST = os.environ.get("SMTP_HOST", "").strip()
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASS = os.environ.get("SMTP_PASS", "").strip()
SMTP_FROM = os.environ.get("SMTP_FROM", "").strip() or SMTP_USER
SYSTEM_MANAGER_NAME = os.environ.get("SYSTEM_MANAGER_NAME", "System Manager").strip() or "System Manager"
SYSTEM_MANAGER_EMAIL = os.environ.get("SYSTEM_MANAGER_EMAIL", "manager@silentstorm.local").strip().lower()
SYSTEM_MANAGER_PASSWORD = os.environ.get("SYSTEM_MANAGER_PASSWORD", "Manager@123").strip()


app = Flask(__name__)
CORS(app, resources={r"/api/*": {"origins": "*"}})

mongo_client = MongoClient(MONGO_URI)
db = mongo_client[MONGO_DB_NAME]


def normalize_role(value):
    role = str(value or "").strip().lower().replace("-", "_")
    if role in {"systemmanager", "system_manager"}:
        return "system_manager"
    return role


def zone_label(zone_letter):
    letter = str(zone_letter or "").strip().upper()
    name = AMRAVATI_ZONE_NAMES.get(letter)
    if name:
        return f"{letter} - {name}"
    return f"Zone {letter}" if letter else "Unknown Zone"


def send_email(to_email, subject, body):
    if not to_email:
        return {"ok": False, "error": "Missing recipient email"}
    if not SMTP_HOST or not SMTP_FROM:
        return {"ok": False, "error": "SMTP is not configured"}
    if not SMTP_USER or not SMTP_PASS:
        return {"ok": False, "error": "SMTP credentials are missing"}

    msg = EmailMessage()
    msg["From"] = SMTP_FROM
    msg["To"] = to_email
    msg["Subject"] = subject
    msg.set_content(body)

    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=20) as server:
            server.starttls()
            server.login(SMTP_USER, SMTP_PASS)
            server.send_message(msg)
        return {"ok": True}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def utc_now():
    return datetime.now(timezone.utc)


def utc_iso_now():
    return utc_now().isoformat()


def local_now():
    return datetime.now(LOCAL_TZ)


def to_local(dt):
    if not isinstance(dt, datetime):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(LOCAL_TZ)


def parse_time_hhmm(value):
    if not value:
        return None
    try:
        parts = str(value).strip().split(":")
        if len(parts) != 2:
            return None
        hour = int(parts[0])
        minute = int(parts[1])
        if hour < 0 or hour > 23 or minute < 0 or minute > 59:
            return None
        return hour, minute
    except Exception:
        return None


def is_before_eta_end(eta_end):
    parsed = parse_time_hhmm(eta_end)
    if not parsed:
        # If eta_end format is unknown, keep auto-assign enabled.
        return True
    now_local = local_now()
    now_minutes = (now_local.hour * 60) + now_local.minute
    eta_minutes = (parsed[0] * 60) + parsed[1]
    return now_minutes <= eta_minutes


def parse_iso_datetime(value):
    try:
        return datetime.fromisoformat(value)
    except Exception:
        return None


def init_db():
    db.users.create_index("email", unique=True)
    db.sessions.create_index("token", unique=True)
    db.bins.create_index("code", unique=True)
    db.worker_tasks.create_index([("worker_email", 1), ("bin_code", 1), ("status", 1)])
    db.bin_fill_history.create_index([("bin_code", 1), ("recorded_at", -1)])
    db.user_issues.create_index([("user_email", 1), ("created_at", -1)])
    db.user_notifications.create_index([("user_email", 1), ("created_at", -1)])
    try:
        db.worker_notifications.create_index(
            [("worker_email", 1), ("created_at", -1)],
            name="worker_email_created_at_idx",
        )
    except OperationFailure:
        # Keep startup resilient for existing DBs with older index definitions.
        pass
    try:
        db.admin_notifications.create_index(
            [("created_at", -1)],
            name="admin_created_at_idx",
        )
    except OperationFailure:
        pass
    try:
        db.worker_locations.create_index(
            [("worker_email", 1)],
            unique=True,
            name="worker_email_unique_idx",
        )
    except OperationFailure:
        pass
    try:
        db.worker_geofence_state.create_index(
            [("worker_email", 1), ("bin_code", 1)],
            unique=True,
            name="worker_bin_unique_idx",
        )
    except OperationFailure:
        pass

    seed_bins()
    seed_fill_history()
    refresh_ai_predictions()
    seed_zone_workers_and_assignments()
    seed_system_manager()


def seed_system_manager():
    now = utc_iso_now()
    # Always enforce a known working system-manager account on startup.
    db.users.update_one(
        {"email": SYSTEM_MANAGER_EMAIL},
        {
            "$set": {
                "name": SYSTEM_MANAGER_NAME,
                "email": SYSTEM_MANAGER_EMAIL,
                "password_hash": generate_password_hash(SYSTEM_MANAGER_PASSWORD),
                "role": "system_manager",
                "updated_at": now,
            },
            "$setOnInsert": {"created_at": now},
        },
        upsert=True,
    )


def seed_bins():
    # 6 Amravati zones with 20 bins each:
    # A -> Rajapeth, B -> Badnera, C -> Camp, D -> Dastur Nagar, E -> Gadge Nagar, F -> Sai Nagar
    zone_centers = {
        "A": (20.9470, 77.7680),
        "B": (20.9440, 77.7860),
        "C": (20.9350, 77.7970),
        "D": (20.9250, 77.7920),
        "E": (20.9220, 77.7760),
        "F": (20.9330, 77.7660),
    }

    bins = []
    now = utc_iso_now()
    for zone_letter in ZONES:
        base_lat, base_lng = zone_centers[zone_letter]
        for idx in range(1, BINS_PER_ZONE + 1):
            code = f"{zone_letter}-{idx}"
            fill_percent = int(clamp_number(56 + ((idx * 3 + (ord(zone_letter) - ord("A")) * 5) % 43), 45, 98))
            trend_per_hour = round(2.8 + ((idx % 9) * 0.55) + ((ord(zone_letter) - ord("A")) * 0.12), 1)
            predicted_full_min = max(30, int((100 - fill_percent) / max(trend_per_hour, 0.1) * 60))
            sensor_status = "calibration" if (idx % 17 == 0 and zone_letter in {"C", "E"}) else "ok"

            # 5x4 grid around each zone center for "nearby" distribution.
            col = (idx - 1) % 5
            row = (idx - 1) // 5
            lat_offset = ((row - 1.5) * 0.0017) + ((col % 2) * 0.00035)
            lng_offset = ((col - 2) * 0.0015) + ((row % 2) * 0.00028)
            bins.append(
                {
                    "code": code,
                    "zone": zone_label(zone_letter),
                    "fill_percent": fill_percent,
                    "trend_per_hour": trend_per_hour,
                    "predicted_full_min": predicted_full_min,
                    "sensor_status": sensor_status,
                    "avg_fill_time_min": 420 + (idx * 12) + ((ord(zone_letter) - ord("A")) * 10),
                    "latitude": round(base_lat + lat_offset, 6),
                    "longitude": round(base_lng + lng_offset, 6),
                    "updated_at": now,
                }
            )

    for bin_doc in bins:
        db.bins.update_one({"code": bin_doc["code"]}, {"$set": bin_doc}, upsert=True)

    valid_codes = {row["code"] for row in bins}
    # Keep task/geofence collections aligned with default seed only when default seed is being applied.
    db.worker_tasks.delete_many({"bin_code": {"$nin": list(valid_codes)}})
    db.worker_geofence_state.delete_many({"bin_code": {"$nin": list(valid_codes)}})


def _worker_seed_profile(zone_letter, slot):
    idx = ((ord(zone_letter) - ord("A")) * WORKERS_PER_ZONE) + slot
    worker_num = idx + 1
    zone_name = zone_label(zone_letter)
    return {
        "name": f"{zone_name} Worker {slot + 1}",
        "email": f"worker{worker_num:02d}@silentstorm.local",
        "password": "Worker@123",
        "zone": zone_name,
        "route_code": f"W{zone_letter}-{slot + 1:02d}",
        "team_code": f"{zone_name} Team",
        "eta_end": "17:40",
    }


def _email_worker_number(email):
    if not email:
        return None
    match = re.search(r"worker(\d+)", str(email).lower())
    if not match:
        return None
    try:
        return int(match.group(1))
    except Exception:
        return None


def seed_zone_workers_and_assignments():
    zone_centers = {
        "A": (20.9470, 77.7680),
        "B": (20.9440, 77.7860),
        "C": (20.9350, 77.7970),
        "D": (20.9250, 77.7920),
        "E": (20.9220, 77.7760),
        "F": (20.9330, 77.7660),
    }
    now = utc_iso_now()

    # Build exactly 12 roster workers (2 per zone), prioritizing existing workerXX IDs.
    existing_workers = list(db.users.find({"role": "worker"}, {"_id": 0, "email": 1, "name": 1}))
    preferred = sorted(
        [w for w in existing_workers if _email_worker_number(w.get("email")) is not None],
        key=lambda w: (_email_worker_number(w.get("email")) or 9999, w.get("email") or ""),
    )

    roster = []
    used_emails = set()
    for row in preferred:
        email = row.get("email")
        if not email or email in used_emails:
            continue
        roster.append({"email": email, "name": row.get("name") or email})
        used_emails.add(email)
        if len(roster) >= (len(ZONES) * WORKERS_PER_ZONE):
            break

    for idx in range(1, (len(ZONES) * WORKERS_PER_ZONE) + 1):
        if len(roster) >= (len(ZONES) * WORKERS_PER_ZONE):
            break
        email = f"worker{idx:02d}@silentstorm.local"
        if email in used_emails:
            continue
        db.users.update_one(
            {"email": email},
            {
                "$setOnInsert": {
                    "name": f"Worker {idx:02d}",
                    "email": email,
                    "password_hash": generate_password_hash("Worker@123"),
                    "role": "worker",
                    "created_at": now,
                },
                "$set": {"updated_at": now},
            },
            upsert=True,
        )
        roster.append({"email": email, "name": f"Worker {idx:02d}"})
        used_emails.add(email)

    roster = roster[: len(ZONES) * WORKERS_PER_ZONE]
    zone_workers = {}
    for idx, row in enumerate(roster):
        zone_letter = ZONES[idx // WORKERS_PER_ZONE]
        slot = idx % WORKERS_PER_ZONE
        profile = _worker_seed_profile(zone_letter, slot)
        profile["email"] = row["email"]
        profile["name"] = row["name"] or profile["name"]
        db.users.update_one(
            {"email": profile["email"]},
            {
                "$set": {
                    "name": profile["name"],
                    "zone": profile["zone"],
                    "role": "worker",
                    "updated_at": now,
                }
            },
            upsert=False,
        )
        zone_workers.setdefault(zone_letter, []).append(profile)

    # Seed worker live positions: two anchors per zone.
    for zone_letter, workers in zone_workers.items():
        base_lat, base_lng = zone_centers[zone_letter]
        for slot, worker in enumerate(workers):
            lat = round(base_lat + ((slot * 2 - 1) * 0.0018), 6)
            lng = round(base_lng + ((slot * 2 - 1) * 0.0016), 6)
            db.worker_locations.update_one(
                {"worker_email": worker["email"]},
                {
                    "$set": {
                        "worker_email": worker["email"],
                        "worker_name": worker["name"],
                        "latitude": lat,
                        "longitude": lng,
                        "updated_at": now,
                    }
                },
                upsert=True,
            )

    # Remove active assignments for workers outside the 12-worker roster.
    roster_emails = {w["email"] for workers in zone_workers.values() for w in workers}
    db.worker_tasks.delete_many({"status": "Assigned", "worker_email": {"$nin": list(roster_emails)}})
    db.users.update_many(
        {"role": "worker", "email": {"$nin": list(roster_emails)}},
        {"$unset": {"zone": ""}, "$set": {"updated_at": now}},
    )

    # Assign 10 nearby bins per worker for every zone (20 bins total per zone).
    for zone_letter, workers in zone_workers.items():
        zone_name = zone_label(zone_letter)
        zone_bins = list(
            db.bins.find(
                {"zone": zone_name},
                {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "predicted_full_min": 1, "latitude": 1, "longitude": 1},
            )
        )
        if not zone_bins:
            continue

        def bin_index(code):
            try:
                return int(str(code).split("-")[1])
            except Exception:
                return 9999

        zone_bins.sort(key=lambda row: bin_index(row.get("code")))
        half = max(1, len(zone_bins) // WORKERS_PER_ZONE)
        groups = [zone_bins[:half], zone_bins[half:half * 2]]
        if len(groups[1]) < half:
            groups[1] = zone_bins[half:]

        for slot, worker in enumerate(workers):
            worker_email = worker["email"]
            worker_loc = db.worker_locations.find_one(
                {"worker_email": worker_email},
                {"_id": 0, "latitude": 1, "longitude": 1},
            ) or {}
            worker_lat = worker_loc.get("latitude", zone_centers[zone_letter][0])
            worker_lng = worker_loc.get("longitude", zone_centers[zone_letter][1])

            target_bins = groups[slot][:10]
            # Enforce exactly 10 active bins per roster worker.
            db.worker_tasks.delete_many({"worker_email": worker_email, "status": "Assigned"})
            for bin_doc in target_bins:
                bin_code = bin_doc.get("code")
                if not bin_code:
                    continue

                # Keep one active assignment per bin, for designated worker.
                db.worker_tasks.delete_many(
                    {
                        "bin_code": bin_code,
                        "status": "Assigned",
                        "worker_email": {"$ne": worker_email},
                    }
                )

                lat = bin_doc.get("latitude")
                lng = bin_doc.get("longitude")
                distance_km = 1.0
                if isinstance(lat, (int, float)) and isinstance(lng, (int, float)):
                    distance_km = round(haversine_km(worker_lat, worker_lng, lat, lng), 2)

                fill = int(bin_doc.get("fill_percent", 0) or 0)
                predicted = bin_doc.get("predicted_full_min")
                priority = derive_worker_priority(fill, predicted)

                db.worker_tasks.insert_one(
                    {
                        "worker_email": worker_email,
                        "route_code": worker["route_code"],
                        "team_code": worker["team_code"],
                        "eta_end": worker["eta_end"],
                        "bin_code": bin_code,
                        "distance_km": distance_km,
                        "priority": priority,
                        "status": "Assigned",
                        "created_at": now,
                        "assigned_by": "zone_seed_auto",
                    }
                )


def clamp_number(value, min_value, max_value):
    return max(min_value, min(max_value, value))


def add_fill_history_point(bin_code, fill_percent, recorded_at=None):
    if not bin_code:
        return
    safe_fill = int(clamp_number(int(fill_percent or 0), 0, 100))
    db.bin_fill_history.insert_one(
        {
            "bin_code": bin_code,
            "fill_percent": safe_fill,
            "recorded_at": recorded_at or utc_iso_now(),
        }
    )


def seed_fill_history():
    bins = list(
        db.bins.find(
            {},
            {"_id": 0, "code": 1, "fill_percent": 1, "trend_per_hour": 1},
        )
    )
    if not bins:
        return

    now = utc_now()
    for bin_doc in bins:
        code = bin_doc.get("code")
        if not code:
            continue
        existing = db.bin_fill_history.count_documents({"bin_code": code})
        if existing >= AI_HISTORY_POINTS:
            continue

        if existing > 0:
            db.bin_fill_history.delete_many({"bin_code": code})

        current_fill = float(bin_doc.get("fill_percent", 0) or 0)
        trend = float(bin_doc.get("trend_per_hour", 4.0) or 4.0)
        points = []
        for idx in range(AI_HISTORY_POINTS - 1, -1, -1):
            hours_ago = idx * 0.5
            estimated_fill = int(round(current_fill - (trend * hours_ago)))
            estimated_fill = int(clamp_number(estimated_fill, 0, 99))
            points.append(
                {
                    "bin_code": code,
                    "fill_percent": estimated_fill,
                    "recorded_at": (now - timedelta(minutes=int(hours_ago * 60))).isoformat(),
                }
            )
        db.bin_fill_history.insert_many(points)


def regression_details(history_rows):
    valid = []
    for row in history_rows:
        row_time = parse_iso_datetime(row.get("recorded_at", ""))
        fill = row.get("fill_percent")
        if row_time is None or not isinstance(fill, (int, float)):
            continue
        valid.append((row_time, float(fill)))

    if len(valid) < 3:
        return None

    valid.sort(key=lambda pair: pair[0])
    t0 = valid[0][0]
    x_vals = [(pair[0] - t0).total_seconds() / 3600 for pair in valid]
    y_vals = [pair[1] for pair in valid]

    x_mean = sum(x_vals) / len(x_vals)
    y_mean = sum(y_vals) / len(y_vals)
    denom = sum((x - x_mean) ** 2 for x in x_vals)
    if denom <= 0:
        return None
    slope = sum((x - x_mean) * (y - y_mean) for x, y in zip(x_vals, y_vals)) / denom

    # R^2 confidence for linear fit quality.
    intercept = y_mean - (slope * x_mean)
    y_hat = [intercept + (slope * x) for x in x_vals]
    ss_tot = sum((y - y_mean) ** 2 for y in y_vals)
    ss_res = sum((y - yh) ** 2 for y, yh in zip(y_vals, y_hat))
    if ss_tot <= 0:
        r2 = 0.0
    else:
        r2 = max(0.0, min(1.0, 1 - (ss_res / ss_tot)))

    return {"slope": slope, "r2": r2, "points": len(valid)}


def predict_time_to_full_minutes(current_fill, trend_per_hour):
    remaining = 100 - float(current_fill or 0)
    if remaining <= 0:
        return 5
    if trend_per_hour <= 0.05:
        return AI_MAX_PREDICT_MIN
    predicted = int(round((remaining / trend_per_hour) * 60))
    return int(clamp_number(predicted, 5, AI_MAX_PREDICT_MIN))


def refresh_ai_predictions(bin_codes=None):
    query = {}
    if bin_codes:
        query["code"] = {"$in": list(bin_codes)}

    bins = list(db.bins.find(query, {"_id": 0, "code": 1, "fill_percent": 1, "trend_per_hour": 1}))
    updated = 0
    for bin_doc in bins:
        code = bin_doc.get("code")
        if not code:
            continue

        history_rows = list(
            db.bin_fill_history.find(
                {"bin_code": code},
                {"_id": 0, "recorded_at": 1, "fill_percent": 1},
            ).sort("recorded_at", 1)
        )

        details = regression_details(history_rows)
        fallback_trend = float(bin_doc.get("trend_per_hour", 4.0) or 4.0)
        chosen_trend = details["slope"] if details and isinstance(details.get("slope"), (int, float)) else fallback_trend
        chosen_trend = float(clamp_number(chosen_trend, 0.2, 25.0))

        # Confidence blends fit quality and sample size.
        fit_conf = details.get("r2", 0.0) if details else 0.0
        sample_conf = min(1.0, (details.get("points", 0) if details else 0) / AI_HISTORY_POINTS)
        confidence = int(round(clamp_number((fit_conf * 0.75) + (sample_conf * 0.25), 0.25, 0.99) * 100))

        predicted_min = predict_time_to_full_minutes(bin_doc.get("fill_percent", 0), chosen_trend)
        db.bins.update_one(
            {"code": code},
            {
                "$set": {
                    "trend_per_hour": round(chosen_trend, 2),
                    "predicted_full_min": predicted_min,
                    "ai_confidence": confidence,
                    "ai_model": {
                        "type": "linear_regression",
                        "history_points": len(history_rows),
                        "r2": round(fit_conf, 3),
                        "trained_at": utc_iso_now(),
                    },
                }
            },
        )
        updated += 1

    return {"updated": updated, "total": len(bins)}


def advance_bin_fill_levels(min_elapsed_minutes=10):
    now_dt = utc_now()
    now_iso = now_dt.isoformat()
    changed_codes = []
    cursor = db.bins.find({}, {"_id": 0, "code": 1, "fill_percent": 1, "trend_per_hour": 1, "updated_at": 1})
    for row in cursor:
        code = row.get("code")
        if not code:
            continue
        last_dt = parse_iso_datetime(row.get("updated_at", ""))
        if not last_dt:
            continue
        elapsed_min = (now_dt - last_dt).total_seconds() / 60
        if elapsed_min < min_elapsed_minutes:
            continue

        current_fill = float(row.get("fill_percent", 0) or 0)
        trend = float(row.get("trend_per_hour", 4.0) or 4.0)
        delta = trend * (elapsed_min / 60)
        new_fill = int(round(clamp_number(current_fill + delta, 0, 100)))
        if new_fill == int(round(current_fill)):
            db.bins.update_one({"code": code}, {"$set": {"updated_at": now_iso}})
            continue

        db.bins.update_one(
            {"code": code},
            {"$set": {"fill_percent": new_fill, "updated_at": now_iso}},
        )
        add_fill_history_point(code, new_fill, now_iso)
        changed_codes.append(code)

    if changed_codes:
        refresh_ai_predictions(changed_codes)
    return changed_codes


def build_ai_predictions(bin_rows, limit=6):
    ranked = []
    for row in bin_rows:
        eta_min = row.get("predicted_full_min")
        fill = row.get("fill_percent")
        if not isinstance(eta_min, (int, float)) or not isinstance(fill, (int, float)):
            continue
        confidence = row.get("ai_confidence")
        conf_value = int(confidence) if isinstance(confidence, (int, float)) else None
        risk = derive_worker_priority(int(fill), eta_min)
        ranked.append(
            {
                "code": row.get("code"),
                "zone": row.get("zone"),
                "fill_percent": int(fill),
                "predicted_full_min": int(eta_min),
                "overflow_eta": format_overflow_eta(eta_min),
                "confidence": conf_value,
                "risk": risk,
            }
        )

    ranked.sort(
        key=lambda x: (
            x["predicted_full_min"],
            -x["fill_percent"],
            -(x["confidence"] if isinstance(x.get("confidence"), int) else 0),
        )
    )
    return ranked[:limit]


def build_admin_time_series():
    now = local_now()
    completed_tasks = list(
        db.worker_tasks.find(
            {"status": "Completed"},
            {"_id": 0, "completed_at": 1, "created_at": 1},
        )
    )

    completed_dates = []
    for row in completed_tasks:
        dt = parse_iso_datetime(row.get("completed_at", "")) or parse_iso_datetime(row.get("created_at", ""))
        local_dt = to_local(dt)
        if local_dt:
            completed_dates.append(local_dt)

    # Day mode -> last 7 days
    day_series = []
    day_keys = []
    for offset in range(6, -1, -1):
        d = (now - timedelta(days=offset)).date()
        day_keys.append(d.isoformat())
        day_series.append({"label": d.strftime("%d %b"), "value": 0})
    day_index = {k: idx for idx, k in enumerate(day_keys)}
    for dt in completed_dates:
        key = dt.date().isoformat()
        if key in day_index:
            day_series[day_index[key]]["value"] += 1

    # Month-wise: last 12 months
    month_points = []
    y = now.year
    m = now.month
    for _ in range(12):
        month_points.append((y, m))
        m -= 1
        if m == 0:
            m = 12
            y -= 1
    month_points.reverse()
    month_series = [{"label": f"{m:02d}/{str(y)[-2:]}", "value": 0} for y, m in month_points]
    month_index = {f"{y}-{m:02d}": idx for idx, (y, m) in enumerate(month_points)}
    for dt in completed_dates:
        key = f"{dt.year}-{dt.month:02d}"
        if key in month_index:
            month_series[month_index[key]]["value"] += 1

    # Year-wise: only last year and this year (auto-rolls every year)
    year_points = [now.year - 1, now.year]
    year_series = [{"label": str(yv), "value": 0} for yv in year_points]
    year_index = {str(yv): idx for idx, yv in enumerate(year_points)}
    for dt in completed_dates:
        key = str(dt.year)
        if key in year_index:
            year_series[year_index[key]]["value"] += 1

    # Fallback for demo to avoid zero-only charts.
    if not completed_dates:
        bins = list(db.bins.find({}, {"_id": 0, "fill_percent": 1, "predicted_full_min": 1}))
        urgent = sum(
            1
            for row in bins
            if (row.get("fill_percent", 0) >= 85)
            or (isinstance(row.get("predicted_full_min"), (int, float)) and row.get("predicted_full_min") <= 180)
        )
        base = max(2, urgent // 5)
        for i, row in enumerate(day_series):
            row["value"] = base + (i % 3)
        for i, row in enumerate(month_series):
            row["value"] = (base * 4) + (i % 4) + (i // 4)
        for i, row in enumerate(year_series):
            row["value"] = (base * 28) + (i * 6)

    return {"day": day_series, "month": month_series, "year": year_series}


def build_admin_bin_analytics():
    bins = list(
        db.bins.find(
            {},
            {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "trend_per_hour": 1, "predicted_full_min": 1},
        )
    )
    if not bins:
        return {
            "bin_code": "--",
            "location": "--",
            "collections": 0,
            "avg_fill_level": 0,
            "fill_level_over_time": [{"label": f"Point {i}", "value": 0} for i in range(1, 5)],
            "collection_frequency": [{"label": f"Point {i}", "value": 0} for i in range(1, 5)],
        }

    # Focus analytics on most critical bin.
    bins.sort(
        key=lambda b: (
            -(int(b.get("fill_percent", 0) or 0)),
            int(b.get("predicted_full_min", 99999) or 99999),
        )
    )
    selected = bins[0]
    code = selected.get("code")
    zone = selected.get("zone", "Zone")
    fill_now = int(selected.get("fill_percent", 0) or 0)
    trend = float(selected.get("trend_per_hour", 3.5) or 3.5)

    now_local = local_now()
    day_points = [(now_local - timedelta(days=offset)).date() for offset in range(3, -1, -1)]
    day_labels = [d.strftime("%d %b") for d in day_points]

    # Fill trend for last 4 days (ascending by date).
    fill_series = []
    for i, label in enumerate(day_labels):
        val = int(clamp_number(fill_now - ((3 - i) * trend * 0.75), 35, 100))
        fill_series.append({"label": label, "value": val})

    # Collection frequency based on completed tasks in same zone, last 4 days.
    collection_series = [{"label": label, "value": 0} for label in day_labels]
    day_index = {d.isoformat(): idx for idx, d in enumerate(day_points)}
    zone_letter = str(code or "A-1").split("-")[0]
    completed_zone_tasks = list(
        db.worker_tasks.find(
            {"status": "Completed", "bin_code": {"$regex": f"^{zone_letter}-"}},
            {"_id": 0, "completed_at": 1, "created_at": 1},
        )
    )
    for row in completed_zone_tasks:
        dt = parse_iso_datetime(row.get("completed_at", "")) or parse_iso_datetime(row.get("created_at", ""))
        local_dt = to_local(dt)
        if not local_dt:
            continue
        key = local_dt.date().isoformat()
        idx = day_index.get(key)
        if idx is not None:
            collection_series[idx]["value"] += 1

    if sum(row["value"] for row in collection_series) == 0:
        # Demo baseline
        collection_series = [
            {"label": day_labels[0], "value": 3},
            {"label": day_labels[1], "value": 3},
            {"label": day_labels[2], "value": 4},
            {"label": day_labels[3], "value": 3},
        ]

    avg_fill = int(round(sum(r["value"] for r in fill_series) / len(fill_series))) if fill_series else fill_now
    collections_total = int(sum(r["value"] for r in collection_series))

    return {
        "bin_code": code or "--",
        "location": zone,
        "collections": collections_total,
        "avg_fill_level": avg_fill,
        "fill_level_over_time": fill_series,
        "collection_frequency": collection_series,
    }


def build_admin_date_analytics(date_value):
    if not isinstance(date_value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_value.strip()):
        return None
    try:
        selected_date = datetime.strptime(date_value.strip(), "%Y-%m-%d").date()
    except Exception:
        return None

    completed_tasks = list(
        db.worker_tasks.find(
            {"status": "Completed"},
            {"_id": 0, "completed_at": 1, "created_at": 1},
        )
    )
    hourly = [0 for _ in range(24)]
    collections = 0
    for row in completed_tasks:
        dt = parse_iso_datetime(row.get("completed_at", "")) or parse_iso_datetime(row.get("created_at", ""))
        local_dt = to_local(dt)
        if not local_dt or local_dt.date() != selected_date:
            continue
        collections += 1
        hourly[int(local_dt.hour)] += 1

    fill_rows = list(
        db.bin_fill_history.find(
            {},
            {"_id": 0, "recorded_at": 1, "fill_percent": 1},
        )
    )
    fill_values = []
    critical_samples = 0
    for row in fill_rows:
        dt = parse_iso_datetime(row.get("recorded_at", ""))
        local_dt = to_local(dt)
        fill = row.get("fill_percent")
        if not local_dt or local_dt.date() != selected_date or not isinstance(fill, (int, float)):
            continue
        safe_fill = int(clamp_number(fill, 0, 100))
        fill_values.append(safe_fill)
        if safe_fill >= 90:
            critical_samples += 1

    avg_fill = int(round(sum(fill_values) / len(fill_values))) if fill_values else 0
    hourly_series = [{"label": f"{h:02d}:00", "value": hourly[h]} for h in range(24)]

    return {
        "date": selected_date.isoformat(),
        "collections": collections,
        "avg_fill_level": avg_fill,
        "critical_samples": critical_samples,
        "hourly_collections": hourly_series,
    }


def build_admin_period_analytics(date_value, mode):
    if not isinstance(date_value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_value.strip()):
        return None
    try:
        selected_date = datetime.strptime(date_value.strip(), "%Y-%m-%d").date()
    except Exception:
        return None

    mode = str(mode or "").strip().lower()
    if mode not in {"week", "month", "year"}:
        return None

    fill_rows = list(
        db.bin_fill_history.find(
            {},
            {"_id": 0, "recorded_at": 1, "fill_percent": 1},
        )
    )
    by_date = {}
    for row in fill_rows:
        dt = parse_iso_datetime(row.get("recorded_at", ""))
        local_dt = to_local(dt)
        fill = row.get("fill_percent")
        if not local_dt or not isinstance(fill, (int, float)):
            continue
        d = local_dt.date()
        by_date.setdefault(d, []).append(int(clamp_number(fill, 0, 100)))

    def date_avg(d):
        vals = by_date.get(d, [])
        return int(round(sum(vals) / len(vals))) if vals else 0

    series = []
    if mode == "week":
        points = [(selected_date - timedelta(days=offset)) for offset in range(6, -1, -1)]
        series = [{"label": d.strftime("%d %b"), "value": date_avg(d)} for d in points]
    elif mode == "month":
        first = selected_date.replace(day=1)
        if first.month == 12:
            next_month = first.replace(year=first.year + 1, month=1)
        else:
            next_month = first.replace(month=first.month + 1)
        last = next_month - timedelta(days=1)
        week_ranges = [
            (1, 7, "W1"),
            (8, 14, "W2"),
            (15, 21, "W3"),
            (22, 28, "W4"),
            (29, 31, "W5"),
        ]
        for start_day, end_day, label in week_ranges:
            start_day = max(1, start_day)
            end_day = min(last.day, end_day)
            if start_day > last.day:
                continue
            vals = []
            for day in range(start_day, end_day + 1):
                vals.extend(by_date.get(first.replace(day=day), []))
            avg = int(round(sum(vals) / len(vals))) if vals else 0
            series.append({"label": label, "value": avg})
    else:  # year
        year = selected_date.year
        for month in range(1, 13):
            first = datetime(year, month, 1).date()
            if month == 12:
                next_month = datetime(year + 1, 1, 1).date()
            else:
                next_month = datetime(year, month + 1, 1).date()
            vals = []
            d = first
            while d < next_month:
                vals.extend(by_date.get(d, []))
                d = d + timedelta(days=1)
            avg = int(round(sum(vals) / len(vals))) if vals else 0
            series.append({"label": first.strftime("%b"), "value": avg})

    overall_avg = int(round(sum(r["value"] for r in series) / len(series))) if series else 0
    return {
        "date": selected_date.isoformat(),
        "mode": mode,
        "average_fill_percent": overall_avg,
        "series": series,
    }


def ensure_worker_tasks(worker_email):
    if db.worker_tasks.count_documents({"worker_email": worker_email}) > 0:
        return

    now = utc_iso_now()
    tasks = [
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "B-1", "distance_km": 1.2, "priority": "Critical", "status": "Assigned", "created_at": now},
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "E-1", "distance_km": 1.9, "priority": "Critical", "status": "Assigned", "created_at": now},
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "C-2", "distance_km": 2.4, "priority": "High", "status": "Assigned", "created_at": now},
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "A-2", "distance_km": 2.8, "priority": "High", "status": "Assigned", "created_at": now},
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "F-3", "distance_km": 3.6, "priority": "Medium", "status": "Completed", "created_at": now},
        {"worker_email": worker_email, "route_code": "W-07", "team_code": "Team 2", "eta_end": "17:40", "bin_code": "D-4", "distance_km": 4.1, "priority": "Medium", "status": "Completed", "created_at": now},
    ]
    db.worker_tasks.insert_many(tasks)


def parse_bearer_token():
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        return None
    return auth_header.split(" ", 1)[1].strip()


def get_session_user():
    token = parse_bearer_token()
    if not token:
        return None

    session = db.sessions.find_one({"token": token})
    if not session:
        return None

    expires_at = parse_iso_datetime(session.get("expires_at", ""))
    if not expires_at or expires_at <= utc_now():
        db.sessions.delete_one({"token": token})
        return None

    user = db.users.find_one({"_id": session["user_id"]})
    if not user:
        db.sessions.delete_one({"token": token})
        return None

    return {
        "id": str(user["_id"]),
        "name": user["name"],
        "email": user["email"],
        "role": normalize_role(user.get("role")),
    }


def require_user():
    user = get_session_user()
    if not user:
        return None, (jsonify({"error": "Unauthorized"}), 401)
    return user, None


def derive_priority(fill_percent):
    if fill_percent >= 90:
        return "Critical"
    if fill_percent >= 80:
        return "High"
    return "Medium"


def derive_worker_priority(fill_percent, predicted_full_min):
    if fill_percent >= 90 or (isinstance(predicted_full_min, (int, float)) and predicted_full_min <= 120):
        return "Critical"
    if fill_percent >= 80 or (isinstance(predicted_full_min, (int, float)) and predicted_full_min <= 240):
        return "High"
    return "Medium"


def derive_bin_status(fill_percent):
    if fill_percent >= 95:
        return "Full"
    if fill_percent >= 80:
        return "Nearly Full"
    if fill_percent >= 50:
        return "Medium"
    return "Empty"


def format_overflow_eta(minutes):
    if not isinstance(minutes, (int, float)) or minutes <= 0:
        return "unknown time"
    total_minutes = int(round(minutes))
    if total_minutes < 60:
        return f"{total_minutes}m"
    hours = total_minutes // 60
    rem_minutes = total_minutes % 60
    if rem_minutes == 0:
        return f"{hours}h"
    return f"{hours}h {rem_minutes}m"


def haversine_km(lat1, lng1, lat2, lng2):
    radius = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2) ** 2
    )
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return radius * c


def optimize_pickup_sequence(pickups):
    if not pickups:
        return []

    current_lat = DEFAULT_CITY_CENTER["lat"]
    current_lng = DEFAULT_CITY_CENTER["lng"]
    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    pending = pickups[:]
    ordered = []

    while pending:
        best_idx = 0
        best_score = None
        for idx, pickup in enumerate(pending):
            lat = pickup.get("latitude")
            lng = pickup.get("longitude")
            if isinstance(lat, (int, float)) and isinstance(lng, (int, float)):
                dist = haversine_km(current_lat, current_lng, lat, lng)
            else:
                dist = 9999.0

            score = dist + (priority_rank.get(pickup.get("priority"), 3) * 3.5)
            if best_score is None or score < best_score:
                best_score = score
                best_idx = idx

        selected = pending.pop(best_idx)
        selected["optimized_order"] = len(ordered) + 1
        ordered.append(selected)

        if isinstance(selected.get("latitude"), (int, float)) and isinstance(
            selected.get("longitude"), (int, float)
        ):
            current_lat = selected["latitude"]
            current_lng = selected["longitude"]

    return ordered


def geofence_radius_m(priority):
    return GEOFENCE_RADIUS_BY_PRIORITY.get(priority, GEOFENCE_RADIUS_BY_PRIORITY["Medium"])


def auto_assign_nearby_bin(worker, worker_lat, worker_lng):
    # Keep worker load bounded for demo behavior.
    pending_count = db.worker_tasks.count_documents(
        {"worker_email": worker["email"], "status": "Assigned"}
    )
    if pending_count >= 8:
        return None

    assigned_bin_codes = set(
        row.get("bin_code")
        for row in db.worker_tasks.find(
            {"status": "Assigned"},
            {"_id": 0, "bin_code": 1},
        )
        if row.get("bin_code")
    )

    candidate_bins = list(
        db.bins.find(
            {"code": {"$nin": list(assigned_bin_codes)}},
            {
                "_id": 0,
                "code": 1,
                "zone": 1,
                "fill_percent": 1,
                "predicted_full_min": 1,
                "latitude": 1,
                "longitude": 1,
            },
        )
    )

    if not candidate_bins:
        return None

    # Detect worker's current zone from nearest known bin.
    nearest_zone = None
    nearest_zone_distance = None
    for bin_doc in candidate_bins:
        lat = bin_doc.get("latitude")
        lng = bin_doc.get("longitude")
        zone = bin_doc.get("zone")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)) or not zone:
            continue
        dist = haversine_km(worker_lat, worker_lng, lat, lng) * 1000
        if nearest_zone_distance is None or dist < nearest_zone_distance:
            nearest_zone_distance = dist
            nearest_zone = zone

    if nearest_zone is None or nearest_zone_distance is None or nearest_zone_distance > WORKER_ZONE_DETECT_RADIUS_M:
        return None

    scored = []
    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    for bin_doc in candidate_bins:
        lat = bin_doc.get("latitude")
        lng = bin_doc.get("longitude")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue
        if bin_doc.get("zone") != nearest_zone:
            continue

        distance_m = haversine_km(worker_lat, worker_lng, lat, lng) * 1000
        if distance_m > AUTO_ASSIGN_NEARBY_DISTANCE_M:
            continue

        fill = int(bin_doc.get("fill_percent", 0) or 0)
        predicted = bin_doc.get("predicted_full_min")
        priority = derive_worker_priority(fill, predicted)
        # Auto-pick only urgent nearby bins.
        if priority not in {"Critical", "High"}:
            continue

        scored.append(
            {
                "bin": bin_doc,
                "distance_m": round(distance_m, 1),
                "priority": priority,
                "rank": priority_rank.get(priority, 9),
                "predicted_full_min": predicted if isinstance(predicted, (int, float)) else 99999,
            }
        )

    if not scored:
        return None

    scored.sort(key=lambda row: (row["rank"], row["predicted_full_min"], row["distance_m"]))
    best = scored[0]
    bin_doc = best["bin"]

    latest_worker_task = db.worker_tasks.find_one(
        {"worker_email": worker["email"]},
        sort=[("_id", -1)],
    )
    route_code = latest_worker_task.get("route_code", "W-07") if latest_worker_task else "W-07"
    team_code = latest_worker_task.get("team_code", "Team 2") if latest_worker_task else "Team 2"
    eta_end = latest_worker_task.get("eta_end", "17:40") if latest_worker_task else "17:40"

    db.worker_tasks.insert_one(
        {
            "worker_email": worker["email"],
            "route_code": route_code,
            "team_code": team_code,
            "eta_end": eta_end,
            "bin_code": bin_doc.get("code"),
            "distance_km": round(best["distance_m"] / 1000, 2),
            "priority": best["priority"],
            "status": "Assigned",
            "created_at": utc_iso_now(),
            "assigned_by": "geofence_auto",
        }
    )

    create_worker_notification(
        worker["email"],
        "Auto Assignment",
        f"{bin_doc.get('code')} auto-assigned: you entered nearby {bin_doc.get('zone')} zone.",
        bin_code=bin_doc.get("code"),
        priority=best["priority"],
    )
    create_admin_notification(
        "Auto Assignment Triggered",
        f"{worker['name']} auto-assigned {bin_doc.get('code')} by geofence proximity.",
        bin_code=bin_doc.get("code"),
        priority=best["priority"],
        worker_email=worker["email"],
    )

    return {
        "bin_code": bin_doc.get("code"),
        "zone": bin_doc.get("zone"),
        "worker_zone": nearest_zone,
        "priority": best["priority"],
        "distance_m": best["distance_m"],
    }


def create_worker_notification(worker_email, title, message, bin_code=None, priority="Info"):
    db.worker_notifications.insert_one(
        {
            "worker_email": worker_email,
            "title": title,
            "message": message,
            "bin_code": bin_code,
            "priority": priority,
            "read": False,
            "created_at": utc_iso_now(),
        }
    )


def create_admin_notification(title, message, bin_code=None, priority="Info", worker_email=None):
    db.admin_notifications.insert_one(
        {
            "title": title,
            "message": message,
            "bin_code": bin_code,
            "priority": priority,
            "worker_email": worker_email,
            "created_at": utc_iso_now(),
        }
    )


def auto_assign_bins_ai(max_assignments=AI_AUTO_ASSIGN_BATCH):
    workers = list(db.users.find({"role": "worker"}, {"_id": 0, "email": 1, "name": 1}))
    if not workers:
        return []

    worker_locations = {
        row.get("worker_email"): row
        for row in db.worker_locations.find(
            {},
            {"_id": 0, "worker_email": 1, "latitude": 1, "longitude": 1},
        )
        if row.get("worker_email")
    }

    assigned_bin_codes = set(
        row.get("bin_code")
        for row in db.worker_tasks.find({"status": "Assigned"}, {"_id": 0, "bin_code": 1})
        if row.get("bin_code")
    )
    candidate_bins = list(
        db.bins.find(
            {"code": {"$nin": list(assigned_bin_codes)}},
            {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "predicted_full_min": 1, "latitude": 1, "longitude": 1},
        )
    )
    if not candidate_bins:
        return []

    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    urgent_bins = []
    for row in candidate_bins:
        fill = int(row.get("fill_percent", 0) or 0)
        predicted = row.get("predicted_full_min")
        risk = derive_worker_priority(fill, predicted)
        if risk in {"Critical", "High"}:
            urgent_bins.append((row, risk))
    urgent_bins.sort(
        key=lambda x: (
            priority_rank.get(x[1], 9),
            x[0].get("predicted_full_min") if isinstance(x[0].get("predicted_full_min"), (int, float)) else 99999,
            -(x[0].get("fill_percent") if isinstance(x[0].get("fill_percent"), (int, float)) else 0),
        )
    )

    assignments = []
    for bin_doc, risk in urgent_bins:
        if len(assignments) >= max_assignments:
            break

        bin_code = bin_doc.get("code")
        if not bin_code:
            continue
        if db.worker_tasks.find_one({"bin_code": bin_code, "status": "Assigned"}):
            continue

        best_worker = None
        best_distance_km = None
        best_score = None
        for worker in workers:
            worker_email = worker.get("email")
            if not worker_email:
                continue

            load = db.worker_tasks.count_documents({"worker_email": worker_email, "status": "Assigned"})
            if load >= AI_AUTO_ASSIGN_MAX_LOAD:
                continue

            loc = worker_locations.get(worker_email) or {}
            worker_lat = loc.get("latitude")
            worker_lng = loc.get("longitude")
            if not isinstance(worker_lat, (int, float)) or not isinstance(worker_lng, (int, float)):
                worker_lat = DEFAULT_CITY_CENTER["lat"]
                worker_lng = DEFAULT_CITY_CENTER["lng"]

            bin_lat = bin_doc.get("latitude")
            bin_lng = bin_doc.get("longitude")
            if isinstance(bin_lat, (int, float)) and isinstance(bin_lng, (int, float)):
                distance_km = haversine_km(worker_lat, worker_lng, bin_lat, bin_lng)
            else:
                distance_km = 4.0

            # Lower score is better: prioritize low load and short distance.
            score = (load * 4.0) + (distance_km * 1.5)
            if best_score is None or score < best_score:
                best_score = score
                best_worker = worker
                best_distance_km = round(distance_km, 2)

        if not best_worker:
            continue

        latest_worker_task = db.worker_tasks.find_one({"worker_email": best_worker["email"]}, sort=[("_id", -1)])
        route_code = latest_worker_task.get("route_code", "W-07") if latest_worker_task else "W-07"
        team_code = latest_worker_task.get("team_code", "Team 2") if latest_worker_task else "Team 2"
        eta_end = latest_worker_task.get("eta_end", "17:40") if latest_worker_task else "17:40"

        db.worker_tasks.insert_one(
            {
                "worker_email": best_worker["email"],
                "route_code": route_code,
                "team_code": team_code,
                "eta_end": eta_end,
                "bin_code": bin_code,
                "distance_km": best_distance_km if isinstance(best_distance_km, (int, float)) else 1.0,
                "priority": risk,
                "status": "Assigned",
                "created_at": utc_iso_now(),
                "assigned_by": "ai_auto",
            }
        )

        create_worker_notification(
            best_worker["email"],
            "Auto Assignment",
            f"{bin_code} ({bin_doc.get('zone', 'Zone')}) auto-assigned ({risk}).",
            bin_code=bin_code,
            priority=risk,
        )
        create_admin_notification(
            "Auto Assignment",
            f"{bin_code} auto-assigned to {best_worker.get('name', best_worker['email'])}.",
            bin_code=bin_code,
            priority=risk,
            worker_email=best_worker["email"],
        )

        assignments.append(
            {
                "bin_code": bin_code,
                "worker_email": best_worker["email"],
                "priority": risk,
                "distance_km": best_distance_km,
            }
        )

    return assignments


def auto_assign_next_task_for_worker(worker):
    if not worker or not worker.get("email"):
        return None

    worker_email = worker["email"]
    latest_worker_task = db.worker_tasks.find_one({"worker_email": worker_email}, sort=[("_id", -1)])
    route_code = latest_worker_task.get("route_code", "W-07") if latest_worker_task else "W-07"
    team_code = latest_worker_task.get("team_code", "Team 2") if latest_worker_task else "Team 2"
    eta_end = latest_worker_task.get("eta_end", "17:40") if latest_worker_task else "17:40"

    # Assign only when worker is still within duty window.
    if not is_before_eta_end(eta_end):
        return None

    # Do not assign if worker still has active tasks.
    active_count = db.worker_tasks.count_documents({"worker_email": worker_email, "status": "Assigned"})
    if active_count > 0:
        return None

    assigned_bin_codes = set(
        row.get("bin_code")
        for row in db.worker_tasks.find({"status": "Assigned"}, {"_id": 0, "bin_code": 1})
        if row.get("bin_code")
    )
    candidate_bins = list(
        db.bins.find(
            {"code": {"$nin": list(assigned_bin_codes)}},
            {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "predicted_full_min": 1, "latitude": 1, "longitude": 1},
        )
    )
    if not candidate_bins:
        return None

    worker_loc = db.worker_locations.find_one(
        {"worker_email": worker_email},
        {"_id": 0, "latitude": 1, "longitude": 1},
    ) or {}
    worker_lat = worker_loc.get("latitude", DEFAULT_CITY_CENTER["lat"])
    worker_lng = worker_loc.get("longitude", DEFAULT_CITY_CENTER["lng"])

    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    ranked = []
    for row in candidate_bins:
        bin_code = row.get("code")
        if not bin_code:
            continue
        fill = int(row.get("fill_percent", 0) or 0)
        predicted = row.get("predicted_full_min")
        priority = derive_worker_priority(fill, predicted)

        distance_km = 4.0
        lat = row.get("latitude")
        lng = row.get("longitude")
        if isinstance(lat, (int, float)) and isinstance(lng, (int, float)):
            distance_km = round(haversine_km(worker_lat, worker_lng, lat, lng), 2)

        ranked.append(
            {
                "code": bin_code,
                "zone": row.get("zone", "Zone"),
                "priority": priority,
                "predicted_full_min": predicted if isinstance(predicted, (int, float)) else 99999,
                "fill_percent": fill,
                "distance_km": distance_km,
            }
        )

    if not ranked:
        return None

    ranked.sort(
        key=lambda row: (
            priority_rank.get(row["priority"], 9),
            row["predicted_full_min"],
            -row["fill_percent"],
            row["distance_km"],
        )
    )
    selected = ranked[0]

    db.worker_tasks.insert_one(
        {
            "worker_email": worker_email,
            "route_code": route_code,
            "team_code": team_code,
            "eta_end": eta_end,
            "bin_code": selected["code"],
            "distance_km": selected["distance_km"],
            "priority": selected["priority"],
            "status": "Assigned",
            "created_at": utc_iso_now(),
            "assigned_by": "auto_after_completion",
        }
    )

    create_worker_notification(
        worker_email,
        "New Bin Assigned",
        f"{selected['code']} in {selected['zone']} auto-assigned ({selected['priority']} priority).",
        bin_code=selected["code"],
        priority=selected["priority"],
    )
    create_admin_notification(
        "Auto Assignment",
        f"{selected['code']} auto-assigned to {worker.get('name', worker_email)} after completion.",
        bin_code=selected["code"],
        priority=selected["priority"],
        worker_email=worker_email,
    )

    return {
        "bin_code": selected["code"],
        "zone": selected["zone"],
        "priority": selected["priority"],
        "distance_km": selected["distance_km"],
    }


def build_worker_geofence_snapshot(worker_email, assigned_pickups, worker_lat=None, worker_lng=None):
    state_rows = list(
        db.worker_geofence_state.find(
            {"worker_email": worker_email},
            {"_id": 0, "bin_code": 1, "inside": 1, "last_distance_m": 1},
        )
    )
    state_by_bin = {row.get("bin_code"): row for row in state_rows if row.get("bin_code")}

    snapshots = []
    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    for pickup in assigned_pickups:
        lat = pickup.get("latitude")
        lng = pickup.get("longitude")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue

        radius_m = geofence_radius_m(pickup.get("priority"))
        distance_m = None
        inside = False

        if isinstance(worker_lat, (int, float)) and isinstance(worker_lng, (int, float)):
            distance_m = round(haversine_km(worker_lat, worker_lng, lat, lng) * 1000, 1)
            inside = distance_m <= radius_m
        else:
            prev = state_by_bin.get(pickup.get("bin_code"), {})
            if isinstance(prev.get("last_distance_m"), (int, float)):
                distance_m = prev.get("last_distance_m")
            inside = bool(prev.get("inside", False))

        snapshots.append(
            {
                "bin_code": pickup.get("bin_code"),
                "priority": pickup.get("priority"),
                "radius_m": radius_m,
                "distance_m": distance_m,
                "inside": inside,
                "latitude": lat,
                "longitude": lng,
                "zone": pickup.get("zone"),
            }
        )

    snapshots.sort(
        key=lambda row: (
            priority_rank.get(row.get("priority"), 9),
            0 if row.get("inside") else 1,
            row.get("distance_m") if isinstance(row.get("distance_m"), (int, float)) else 999999,
        )
    )
    return snapshots


def evaluate_worker_geofence(worker, worker_lat, worker_lng):
    tasks = list(
        db.worker_tasks.find(
            {"worker_email": worker["email"], "status": "Assigned"},
            {"_id": 0, "bin_code": 1},
        )
    )
    if not tasks:
        return [], []

    bin_codes = [row.get("bin_code") for row in tasks if row.get("bin_code")]
    bins = {
        b["code"]: b
        for b in db.bins.find(
            {"code": {"$in": bin_codes}},
            {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "predicted_full_min": 1, "latitude": 1, "longitude": 1},
        )
    }

    now = utc_iso_now()
    geofence_rows = []
    events = []

    for task in tasks:
        bin_code = task.get("bin_code")
        bin_doc = bins.get(bin_code, {})
        lat = bin_doc.get("latitude")
        lng = bin_doc.get("longitude")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue

        fill = int(bin_doc.get("fill_percent", 0) or 0)
        predicted_full = bin_doc.get("predicted_full_min")
        priority = derive_worker_priority(fill, predicted_full)
        radius_m = geofence_radius_m(priority)
        distance_m = round(haversine_km(worker_lat, worker_lng, lat, lng) * 1000, 1)
        inside = distance_m <= radius_m

        previous = db.worker_geofence_state.find_one({"worker_email": worker["email"], "bin_code": bin_code})
        was_inside = bool(previous.get("inside")) if previous else False

        if inside and not was_inside:
            message = f"You entered geofence for {bin_code} ({priority})."
            create_worker_notification(
                worker["email"],
                "Geofence Entered",
                message,
                bin_code=bin_code,
                priority=priority,
            )
            create_admin_notification(
                "Worker Entered Geofence",
                f"{worker['name']} entered geofence for {bin_code} in {bin_doc.get('zone', 'assigned zone')}.",
                bin_code=bin_code,
                priority=priority,
                worker_email=worker["email"],
            )
            events.append({"type": "enter", "bin_code": bin_code, "priority": priority})
        elif (not inside) and was_inside:
            message = f"You exited geofence for {bin_code}."
            create_worker_notification(
                worker["email"],
                "Geofence Exited",
                message,
                bin_code=bin_code,
                priority="Info",
            )
            events.append({"type": "exit", "bin_code": bin_code, "priority": priority})

        db.worker_geofence_state.update_one(
            {"worker_email": worker["email"], "bin_code": bin_code},
            {
                "$set": {
                    "worker_email": worker["email"],
                    "bin_code": bin_code,
                    "zone": bin_doc.get("zone"),
                    "priority": priority,
                    "radius_m": radius_m,
                    "inside": inside,
                    "last_distance_m": distance_m,
                    "updated_at": now,
                    "inside_since": now if (inside and not was_inside) else (previous.get("inside_since") if (inside and was_inside) else None),
                }
            },
            upsert=True,
        )

        geofence_rows.append(
            {
                "bin_code": bin_code,
                "priority": priority,
                "radius_m": radius_m,
                "distance_m": distance_m,
                "inside": inside,
                "latitude": lat,
                "longitude": lng,
                "zone": bin_doc.get("zone"),
            }
        )

    return geofence_rows, events


def complete_bin_for_worker(worker, bin_code, source="manual"):
    task = db.worker_tasks.find_one(
        {
            "worker_email": worker["email"],
            "bin_code": bin_code,
            "status": "Assigned",
        },
        sort=[("_id", 1)],
    )
    if not task:
        return {"ok": False, "error": "Assigned task not found"}

    now = utc_iso_now()
    db.worker_tasks.update_one(
        {"_id": task["_id"]},
        {"$set": {"status": "Completed", "completed_at": now}},
    )
    new_fill = 18
    db.bins.update_one(
        {"code": bin_code},
        {
            "$set": {
                "fill_percent": new_fill,
                "trend_per_hour": 2.2,
                "predicted_full_min": 540,
                "sensor_status": "ok",
                "updated_at": now,
            }
        },
    )
    add_fill_history_point(bin_code, new_fill, now)
    refresh_ai_predictions([bin_code])
    db.worker_geofence_state.delete_one({"worker_email": worker["email"], "bin_code": bin_code})
    worker_title = "Collection Completed"
    worker_msg = f"{bin_code} marked as collected successfully."
    admin_title = "Bin Collected"
    admin_msg = f"{worker['name']} ({worker['email']}) marked {bin_code} as collected."
    if source == "auto_geofence":
        worker_title = "Auto Collection Completed"
        worker_msg = f"{bin_code} auto-marked collected by geofence."
        admin_title = "Bin Auto-Collected"
        admin_msg = f"{worker['name']} ({worker['email']}) auto-collected {bin_code} by geofence."
    elif source == "auto_sensor":
        worker_title = "Auto Collection Completed"
        worker_msg = f"{bin_code} auto-marked collected by sensor-empty detection."
        admin_title = "Bin Auto-Collected"
        admin_msg = f"{worker['name']} ({worker['email']}) auto-collected {bin_code} by sensor-empty detection."

    create_worker_notification(
        worker["email"],
        worker_title,
        worker_msg,
        bin_code=bin_code,
        priority="Info",
    )
    create_admin_notification(
        admin_title,
        admin_msg,
        bin_code=bin_code,
        priority="Info",
        worker_email=worker["email"],
    )
    auto_assigned = auto_assign_next_task_for_worker(worker)
    return {"ok": True, "message": f"{bin_code} marked as collected", "auto_assigned": auto_assigned}


def auto_complete_bins_by_geofence(worker, geofence_rows):
    completed = []
    now_dt = utc_now()
    for row in geofence_rows:
        if not row.get("inside"):
            continue
        bin_code = row.get("bin_code")
        if not bin_code:
            continue
        radius_m = float(row.get("radius_m", 0) or 0)
        distance_m = float(row.get("distance_m", 999999) or 999999)
        if radius_m <= 0 or distance_m > (radius_m * AI_AUTO_COMPLETE_DISTANCE_FACTOR):
            continue

        state = db.worker_geofence_state.find_one(
            {"worker_email": worker["email"], "bin_code": bin_code},
            {"_id": 0, "inside_since": 1},
        )
        inside_since_dt = parse_iso_datetime(state.get("inside_since", "")) if state else None
        if inside_since_dt is None:
            continue

        dwell_seconds = (now_dt - inside_since_dt).total_seconds()
        if dwell_seconds < AI_AUTO_COMPLETE_MIN_SECONDS:
            continue

        result = complete_bin_for_worker(worker, bin_code, source="auto_geofence")
        if result.get("ok"):
            completed.append(
                {
                    "bin_code": bin_code,
                    "dwell_seconds": int(dwell_seconds),
                    "auto_assigned": result.get("auto_assigned"),
                }
            )

    return completed


def auto_complete_bins_by_sensor_empty():
    assigned_tasks = list(
        db.worker_tasks.find(
            {"status": "Assigned"},
            {"_id": 0, "worker_email": 1, "bin_code": 1},
        )
    )
    if not assigned_tasks:
        return []

    bin_codes = [row.get("bin_code") for row in assigned_tasks if row.get("bin_code")]
    sensor_bins = {
        row.get("code"): row
        for row in db.bins.find(
            {"code": {"$in": bin_codes}},
            {"_id": 0, "code": 1, "fill_percent": 1, "sensor_status": 1},
        )
        if row.get("code")
    }

    worker_map = {
        row.get("email"): row
        for row in db.users.find({"role": "worker"}, {"_id": 0, "name": 1, "email": 1})
        if row.get("email")
    }

    completed = []
    auto_assigned = []
    seen_pairs = set()
    for task in assigned_tasks:
        worker_email = task.get("worker_email")
        bin_code = task.get("bin_code")
        if not worker_email or not bin_code:
            continue
        key = (worker_email, bin_code)
        if key in seen_pairs:
            continue
        seen_pairs.add(key)

        bin_doc = sensor_bins.get(bin_code)
        if not bin_doc:
            continue
        fill = bin_doc.get("fill_percent")
        sensor_status = str(bin_doc.get("sensor_status", "ok")).lower()
        if not isinstance(fill, (int, float)):
            continue
        if fill > SENSOR_EMPTY_THRESHOLD:
            continue
        if sensor_status not in {"ok", "normal"}:
            continue

        worker = worker_map.get(worker_email)
        if not worker:
            continue

        result = complete_bin_for_worker(worker, bin_code, source="auto_sensor")
        if result.get("ok"):
            completed.append({"worker_email": worker_email, "bin_code": bin_code, "fill_percent": int(fill)})
            if result.get("auto_assigned"):
                next_bin = dict(result["auto_assigned"])
                next_bin["worker_email"] = worker_email
                auto_assigned.append(next_bin)

    return {"completed": completed, "auto_assigned": auto_assigned}


@app.get("/api/health")
def health():
    return jsonify({"ok": True})


@app.post("/api/auth/signup")
def signup():
    payload = request.get_json(silent=True) or {}
    name = str(payload.get("name", "")).strip()
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", "")).strip()
    requested_role = str(payload.get("role", "")).strip().lower()
    role = "user"

    # Public signup is restricted to citizen accounts only.
    if requested_role and requested_role != "user":
        return jsonify({"error": "Only citizen accounts can be created from signup."}), 403

    if not name or not email or not password:
        return jsonify({"error": "Invalid input"}), 400

    now = utc_iso_now()
    password_hash = generate_password_hash(password)

    try:
        result = db.users.insert_one(
            {
                "name": name,
                "email": email,
                "password_hash": password_hash,
                "role": role,
                "created_at": now,
            }
        )
    except DuplicateKeyError:
        return jsonify({"error": "Email already registered"}), 409

    token = secrets.token_urlsafe(32)
    expires_at = (utc_now() + timedelta(hours=TOKEN_TTL_HOURS)).isoformat()
    db.sessions.insert_one(
        {
            "user_id": result.inserted_id,
            "token": token,
            "expires_at": expires_at,
            "created_at": now,
        }
    )

    return (
        jsonify(
            {
                "token": token,
                "user": {"name": name, "email": email, "role": role},
            }
        ),
        201,
    )


@app.post("/api/auth/login")
def login():
    payload = request.get_json(silent=True) or {}
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", "")).strip()

    if not email or not password:
        return jsonify({"error": "Invalid credentials"}), 400

    user = db.users.find_one({"email": email})
    if not user or not check_password_hash(user["password_hash"], password):
        return jsonify({"error": "Invalid credentials"}), 401

    token = secrets.token_urlsafe(32)
    now = utc_iso_now()
    expires_at = (utc_now() + timedelta(hours=TOKEN_TTL_HOURS)).isoformat()
    db.sessions.insert_one(
        {
            "user_id": user["_id"],
            "token": token,
            "expires_at": expires_at,
            "created_at": now,
        }
    )

    role = normalize_role(user.get("role"))
    return jsonify(
        {
            "token": token,
            "user": {
                "name": user["name"],
                "email": user["email"],
                "role": role,
            },
        }
    )


@app.get("/api/auth/me")
def me():
    user = get_session_user()
    if not user:
        return jsonify({"error": "Unauthorized"}), 401
    return jsonify({"user": user})


@app.post("/api/auth/logout")
def logout():
    token = parse_bearer_token()
    if token:
        db.sessions.delete_one({"token": token})
    return jsonify({"ok": True})


@app.get("/api/system/users")
def system_users_list():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "system_manager":
        return jsonify({"error": "Forbidden"}), 403

    role_filter = str(request.args.get("role", "")).strip().lower()
    allowed = {"admin", "worker"}
    query = {"role": {"$in": list(allowed)}}
    if role_filter in allowed:
        query = {"role": role_filter}

    rows = list(
        db.users.find(
            query,
            {"_id": 0, "name": 1, "email": 1, "role": 1, "zone": 1, "phone": 1, "created_at": 1, "updated_at": 1},
        )
    )
    rows.sort(key=lambda row: (row.get("role") or "", row.get("name") or "", row.get("email") or ""))
    return jsonify({"users": rows})


@app.post("/api/system/users/create")
def system_users_create():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "system_manager":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    name = str(payload.get("name", "")).strip()
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", "")).strip()
    role = str(payload.get("role", "")).strip().lower()
    zone = str(payload.get("zone", "")).strip() or None
    phone = str(payload.get("phone", "")).strip() or None

    if role not in {"admin", "worker"}:
        return jsonify({"error": "Role must be admin or worker"}), 400
    if not name or not email or not password:
        return jsonify({"error": "name, email and password are required"}), 400
    if len(password) < 6:
        return jsonify({"error": "Password must be at least 6 characters"}), 400

    now = utc_iso_now()
    try:
        db.users.insert_one(
            {
                "name": name,
                "email": email,
                "password_hash": generate_password_hash(password),
                "role": role,
                "zone": zone,
                "phone": phone,
                "created_at": now,
                "updated_at": now,
            }
        )
    except DuplicateKeyError:
        return jsonify({"error": "Email already registered"}), 409

    return jsonify({"ok": True, "message": f"{role.title()} account created for {email}"})


@app.post("/api/system/users/update")
def system_users_update():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "system_manager":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    email = str(payload.get("email", "")).strip().lower()
    name = str(payload.get("name", "")).strip()
    password = str(payload.get("password", "")).strip()
    zone = str(payload.get("zone", "")).strip()
    phone = str(payload.get("phone", "")).strip()

    if not email:
        return jsonify({"error": "email is required"}), 400
    target = db.users.find_one({"email": email})
    if not target:
        return jsonify({"error": "User not found"}), 404
    if target.get("role") not in {"admin", "worker"}:
        return jsonify({"error": "Only admin/worker accounts can be updated here"}), 400

    updates = {"updated_at": utc_iso_now()}
    if name:
        updates["name"] = name
    if zone:
        updates["zone"] = zone
    if phone:
        updates["phone"] = phone
    if password:
        if len(password) < 6:
            return jsonify({"error": "Password must be at least 6 characters"}), 400
        updates["password_hash"] = generate_password_hash(password)

    db.users.update_one({"email": email}, {"$set": updates})
    return jsonify({"ok": True, "message": f"Account updated for {email}"})


@app.post("/api/system/users/delete")
def system_users_delete():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "system_manager":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    email = str(payload.get("email", "")).strip().lower()
    if not email:
        return jsonify({"error": "email is required"}), 400
    target = db.users.find_one({"email": email})
    if not target:
        return jsonify({"error": "User not found"}), 404
    if target.get("role") not in {"admin", "worker"}:
        return jsonify({"error": "Only admin/worker accounts can be removed here"}), 400

    db.sessions.delete_many({"user_id": target["_id"]})
    db.worker_tasks.delete_many({"worker_email": email})
    db.worker_locations.delete_many({"worker_email": email})
    db.worker_notifications.delete_many({"worker_email": email})
    db.users.delete_one({"email": email})

    return jsonify({"ok": True, "message": f"Account removed for {email}"})


@app.get("/api/settings")
def get_settings():
    user, error = require_user()
    if error:
        return error

    user_doc = db.users.find_one(
        {"email": user["email"]},
        {"_id": 0, "name": 1, "email": 1, "role": 1, "phone": 1, "theme": 1, "updated_at": 1},
    )
    if not user_doc:
        return jsonify({"error": "User not found"}), 404

    return jsonify(
        {
            "profile": {
                "name": user_doc.get("name", ""),
                "email": user_doc.get("email", ""),
                "role": user_doc.get("role", ""),
                "phone": user_doc.get("phone", ""),
                "theme": user_doc.get("theme", "dark"),
                "updated_at": user_doc.get("updated_at"),
            }
        }
    )


@app.post("/api/settings/profile")
def update_settings_profile():
    user, error = require_user()
    if error:
        return error

    payload = request.get_json(silent=True) or {}
    name = str(payload.get("name", "")).strip()
    phone = str(payload.get("phone", "")).strip()

    if not name:
        return jsonify({"error": "Name is required"}), 400
    if phone and len(phone) > 20:
        return jsonify({"error": "Phone is too long"}), 400

    now = utc_iso_now()
    db.users.update_one(
        {"email": user["email"]},
        {"$set": {"name": name, "phone": phone, "updated_at": now}},
    )

    return jsonify({"ok": True, "message": "Profile updated successfully"})


@app.post("/api/settings/password")
def update_settings_password():
    user, error = require_user()
    if error:
        return error

    payload = request.get_json(silent=True) or {}
    current_password = str(payload.get("current_password", "")).strip()
    new_password = str(payload.get("new_password", "")).strip()
    confirm_password = str(payload.get("confirm_password", "")).strip()

    if not current_password or not new_password or not confirm_password:
        return jsonify({"error": "All password fields are required"}), 400
    if new_password != confirm_password:
        return jsonify({"error": "New password and confirm password do not match"}), 400
    if len(new_password) < 8:
        return jsonify({"error": "New password must be at least 8 characters"}), 400

    user_doc = db.users.find_one({"email": user["email"]})
    if not user_doc or not check_password_hash(user_doc.get("password_hash", ""), current_password):
        return jsonify({"error": "Current password is incorrect"}), 401

    db.users.update_one(
        {"email": user["email"]},
        {"$set": {"password_hash": generate_password_hash(new_password), "updated_at": utc_iso_now()}},
    )
    return jsonify({"ok": True, "message": "Password changed successfully"})


@app.post("/api/settings/theme")
def update_settings_theme():
    user, error = require_user()
    if error:
        return error

    payload = request.get_json(silent=True) or {}
    theme = str(payload.get("theme", "")).strip().lower()
    if theme not in {"dark", "light"}:
        return jsonify({"error": "Theme must be dark or light"}), 400

    db.users.update_one(
        {"email": user["email"]},
        {"$set": {"theme": theme, "updated_at": utc_iso_now()}},
    )
    return jsonify({"ok": True, "message": "Theme saved successfully"})


@app.get("/api/dashboard/admin")
def admin_dashboard():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    advance_bin_fill_levels()
    sensor_auto_result = auto_complete_bins_by_sensor_empty()
    sensor_auto_completed = sensor_auto_result.get("completed", [])
    auto_ai_assignments = auto_assign_bins_ai()
    bins = list(db.bins.find({}, {"_id": 0}))
    total_bins = len(bins)
    critical_bins = sum(1 for b in bins if b.get("fill_percent", 0) >= 85 or b.get("predicted_full_min", 99999) <= 120)

    avg_fill_time_raw = [b.get("avg_fill_time_min", 0) for b in bins if isinstance(b.get("avg_fill_time_min"), (int, float))]
    avg_fill_time = (sum(avg_fill_time_raw) / len(avg_fill_time_raw)) if avg_fill_time_raw else 0

    trend_values = [b.get("trend_per_hour", 0) for b in bins if isinstance(b.get("trend_per_hour"), (int, float))]
    trend_avg = (sum(trend_values) / len(trend_values)) if trend_values else 0

    total_tasks = db.worker_tasks.count_documents({})
    completed_tasks = db.worker_tasks.count_documents({"status": "Completed"})
    efficiency = round((completed_tasks / total_tasks) * 100) if total_tasks else 0

    alert_bins = [
        b
        for b in bins
        if b.get("fill_percent", 0) >= 80 or b.get("sensor_status") == "calibration"
    ]
    alert_bins.sort(key=lambda x: x.get("predicted_full_min", 99999))

    alerts = []
    for row in alert_bins[:6]:
        if row.get("sensor_status") == "calibration":
            alerts.append(f"{row.get('zone')}: Bin {row.get('code')} sensor calibration pending")
        else:
            alerts.append(
                f"{row.get('zone')}: Bin {row.get('code')} will overflow in {format_overflow_eta(row.get('predicted_full_min'))}"
            )

    zone_summary = {}
    for b in bins:
        zone = b.get("zone", "Unknown")
        zone_data = zone_summary.setdefault(zone, {"total": 0, "critical": 0})
        zone_data["total"] += 1
        if b.get("fill_percent", 0) >= 85 or b.get("predicted_full_min", 99999) <= 120:
            zone_data["critical"] += 1

    # Demo trend points derived from current average trend for a 6-hour lookback.
    trend_step = round((trend_avg or 0.0) * 0.6, 2)
    trend_history = []
    current_level = 45.0
    for hour in range(6, -1, -1):
        level = max(8.0, min(99.0, current_level - (hour * trend_step)))
        trend_history.append({"label": f"-{hour}h", "value": round(level, 1)})

    map_rows = [
        {
            "code": b.get("code"),
            "zone": b.get("zone"),
            "fill_percent": b.get("fill_percent"),
            "predicted_full_min": b.get("predicted_full_min"),
            "ai_confidence": b.get("ai_confidence"),
            "sensor_status": b.get("sensor_status"),
            "latitude": b.get("latitude"),
            "longitude": b.get("longitude"),
        }
        for b in bins
        if isinstance(b.get("latitude"), (int, float)) and isinstance(b.get("longitude"), (int, float))
    ]

    workers = list(
        db.users.find(
            {"role": "worker"},
            {"_id": 0, "name": 1, "email": 1, "zone": 1, "created_at": 1},
        )
    )
    worker_by_email = {row.get("email"): row for row in workers if row.get("email")}
    worker_location_rows = []
    for loc in db.worker_locations.find(
        {},
        {"_id": 0, "worker_email": 1, "worker_name": 1, "latitude": 1, "longitude": 1, "updated_at": 1},
    ):
        worker_email = loc.get("worker_email")
        if not worker_email:
            continue
        user_doc = worker_by_email.get(worker_email, {})
        active_tasks = db.worker_tasks.count_documents({"worker_email": worker_email, "status": "Assigned"})
        worker_location_rows.append(
            {
                "worker_email": worker_email,
                "worker_name": user_doc.get("name") or loc.get("worker_name") or worker_email,
                "latitude": loc.get("latitude"),
                "longitude": loc.get("longitude"),
                "updated_at": loc.get("updated_at"),
                "active_tasks": active_tasks,
            }
        )

    assigned_bin_codes = set(
        task.get("bin_code")
        for task in db.worker_tasks.find(
            {"status": "Assigned"},
            {"_id": 0, "bin_code": 1},
        )
        if task.get("bin_code")
    )
    assignable_bins = [
        {
            "code": b.get("code"),
            "zone": b.get("zone"),
            "fill_percent": b.get("fill_percent"),
            "priority_hint": derive_priority(b.get("fill_percent", 0)),
            "ai_confidence": b.get("ai_confidence"),
        }
        for b in bins
        if b.get("code") not in assigned_bin_codes
    ]
    assignable_bins.sort(key=lambda b: b.get("fill_percent", 0), reverse=True)

    # Zone workforce summary: workers + assigned load + bin counts per zone.
    assigned_tasks = list(
        db.worker_tasks.find(
            {"status": "Assigned"},
            {"_id": 0, "worker_email": 1, "bin_code": 1},
        )
    )
    zone_by_bin = {row.get("code"): row.get("zone") for row in bins if row.get("code") and row.get("zone")}
    worker_zone_map = {row.get("email"): row.get("zone") for row in workers if row.get("email")}
    zone_workforce_map = {}
    for zone_letter in ZONES:
        zone_name = zone_label(zone_letter)
        zone_workforce_map[zone_name] = {
            "zone": zone_name,
            "workers": 0,
            "total_bins": int(zone_summary.get(zone_name, {}).get("total", 0)),
            "assigned_bins": 0,
            "bins_per_worker": 0,
        }

    for worker in workers:
        zone_name = worker.get("zone")
        if zone_name in zone_workforce_map:
            zone_workforce_map[zone_name]["workers"] += 1

    for row in assigned_tasks:
        bin_code = row.get("bin_code")
        zone_name = zone_by_bin.get(bin_code)
        if zone_name in zone_workforce_map:
            zone_workforce_map[zone_name]["assigned_bins"] += 1

    for zone_name, row in zone_workforce_map.items():
        workers_count = row["workers"]
        row["bins_per_worker"] = int(round(row["total_bins"] / workers_count)) if workers_count else 0
        if workers_count == 0:
            # fallback by task-derived worker zone when profile zone missing
            worker_emails_in_zone = {
                task.get("worker_email")
                for task in assigned_tasks
                if zone_by_bin.get(task.get("bin_code")) == zone_name and task.get("worker_email")
            }
            row["workers"] = len(worker_emails_in_zone)
            row["bins_per_worker"] = int(round(row["total_bins"] / row["workers"])) if row["workers"] else 0
    zone_workforce_summary = [zone_workforce_map[zone_label(z)] for z in ZONES]

    avg_minutes = int(avg_fill_time or 0)
    admin_notifications = list(
        db.admin_notifications.find(
            {},
            {"_id": 0, "title": 1, "message": 1, "bin_code": 1, "priority": 1, "worker_email": 1, "created_at": 1},
        )
        .sort("created_at", -1)
        .limit(8)
    )
    return jsonify(
        {
            "kpis": {
                "total_bins": total_bins,
                "critical_now": critical_bins,
                "avg_fill_time": f"{avg_minutes // 60}h {avg_minutes % 60}m",
                "collection_efficiency": f"{efficiency}%",
                "avg_fill_trend": round(trend_avg or 0.0, 1),
            },
            "alerts": alerts,
            "zone_summary": zone_summary,
            "trend_history": trend_history,
            "assignment_options": {
                "workers": workers,
                "bins": assignable_bins,
            },
            "ai_predictions": build_ai_predictions(bins, 8),
            "time_series": build_admin_time_series(),
            "bin_analytics": build_admin_bin_analytics(),
            "auto_ai_assignments": auto_ai_assignments,
            "auto_sensor_completed": sensor_auto_completed,
            "admin_notifications": admin_notifications,
            "worker_locations": worker_location_rows,
            "worker_accounts": sorted(
                [
                    {
                        "name": row.get("name") or "--",
                        "email": row.get("email") or "--",
                        "zone": row.get("zone") or "--",
                        "created_at": row.get("created_at"),
                    }
                    for row in workers
                ],
                key=lambda row: (row.get("zone") or "", row.get("name") or "", row.get("email") or ""),
            ),
            "zone_workforce_summary": zone_workforce_summary,
            "map_center": DEFAULT_CITY_CENTER,
            "bins": map_rows,
        }
    )


@app.get("/api/admin/workers")
def admin_workers_list():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    rows = list(
        db.users.find(
            {"role": "worker"},
            {"_id": 0, "name": 1, "email": 1, "zone": 1, "created_at": 1},
        )
    )
    rows.sort(key=lambda row: (row.get("zone") or "", row.get("name") or "", row.get("email") or ""))
    return jsonify(
        {
            "workers": [
                {
                    "name": row.get("name") or "--",
                    "email": row.get("email") or "--",
                    "zone": row.get("zone") or "--",
                    "created_at": row.get("created_at"),
                }
                for row in rows
            ]
        }
    )


@app.post("/api/admin/workers/create")
def admin_create_worker():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    name = str(payload.get("name", "")).strip()
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", "")).strip()
    zone = str(payload.get("zone", "")).strip()

    if not name or not email or not password:
        return jsonify({"error": "name, email and password are required"}), 400
    if "@" not in email or "." not in email.split("@")[-1]:
        return jsonify({"error": "Enter a valid email"}), 400
    if len(password) < 6:
        return jsonify({"error": "Password must be at least 6 characters"}), 400

    now = utc_iso_now()
    try:
        db.users.insert_one(
            {
                "name": name,
                "email": email,
                "password_hash": generate_password_hash(password),
                "role": "worker",
                "zone": zone or None,
                "created_at": now,
                "updated_at": now,
            }
        )
    except DuplicateKeyError:
        return jsonify({"error": "Email already registered"}), 409

    db.worker_locations.update_one(
        {"worker_email": email},
        {
            "$setOnInsert": {
                "worker_email": email,
                "worker_name": name,
                "latitude": DEFAULT_CITY_CENTER["lat"],
                "longitude": DEFAULT_CITY_CENTER["lng"],
                "updated_at": now,
            }
        },
        upsert=True,
    )

    subject = "SilentStorm Worker Account Created"
    body = (
        f"Hello {name},\n\n"
        "Your SilentStorm worker account has been created successfully.\n\n"
        f"Login ID (Email): {email}\n"
        f"Password: {password}\n\n"
        "Please login and change your password after first sign in.\n\n"
        "Regards,\nSilentStorm Admin"
    )
    mail_result = send_email(email, subject, body)
    create_admin_notification(
        "Worker Account Created",
        f"Worker account created for {name} ({email}).",
        worker_email=email,
        priority="Info",
    )

    return jsonify(
        {
            "ok": True,
            "message": "Worker account created successfully.",
            "email_sent": bool(mail_result.get("ok")),
            "email_error": None if mail_result.get("ok") else (mail_result.get("error") or "Email could not be sent"),
        }
    )


@app.get("/api/dashboard/worker")
def worker_dashboard():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "worker":
        return jsonify({"error": "Forbidden"}), 403

    advance_bin_fill_levels()
    sensor_auto_result = auto_complete_bins_by_sensor_empty()
    sensor_auto_completed = sensor_auto_result.get("completed", [])
    auto_assign_bins_ai()
    ensure_worker_tasks(user["email"])
    tasks = list(db.worker_tasks.find({"worker_email": user["email"]}))
    if not tasks:
        return jsonify({"error": "No tasks found"}), 404

    bin_codes = [task.get("bin_code") for task in tasks if task.get("bin_code")]
    bins = {
        b["code"]: b
        for b in db.bins.find(
            {"code": {"$in": bin_codes}},
            {"_id": 0},
        )
    }

    assigned = sum(1 for row in tasks if row.get("status") == "Assigned")
    completed = sum(1 for row in tasks if row.get("status") == "Completed")
    total = len(tasks)
    first = tasks[0]

    all_pickups = []
    for row in tasks:
        bin_data = bins.get(row.get("bin_code"), {})
        fill_percent = int(bin_data.get("fill_percent", 0) or 0)
        predicted_full_min = bin_data.get("predicted_full_min")
        dynamic_priority = derive_worker_priority(fill_percent, predicted_full_min)
        all_pickups.append(
            {
                "bin_code": row.get("bin_code"),
                "distance_km": row.get("distance_km"),
                "priority": dynamic_priority,
                "status": row.get("status"),
                "zone": bin_data.get("zone"),
                "fill_percent": fill_percent,
                "predicted_full_min": predicted_full_min,
                "ai_confidence": bin_data.get("ai_confidence"),
                "sensor_status": bin_data.get("sensor_status"),
                "latitude": bin_data.get("latitude"),
                "longitude": bin_data.get("longitude"),
            }
        )

    assigned_pickups = [pickup for pickup in all_pickups if pickup.get("status") == "Assigned"]
    completed_pickups = [pickup for pickup in all_pickups if pickup.get("status") == "Completed"]
    priority_rank = {"Critical": 0, "High": 1, "Medium": 2}
    assigned_pickups.sort(
        key=lambda row: (
            priority_rank.get(row.get("priority"), 3),
            row.get("predicted_full_min") if isinstance(row.get("predicted_full_min"), (int, float)) else 99999,
            -(row.get("fill_percent") if isinstance(row.get("fill_percent"), (int, float)) else 0),
        )
    )
    pickups = assigned_pickups + completed_pickups
    notifications = list(
        db.worker_notifications.find(
            {"worker_email": user["email"]},
            {"_id": 0, "title": 1, "message": 1, "bin_code": 1, "priority": 1, "created_at": 1, "read": 1},
        )
        .sort("created_at", -1)
        .limit(8)
    )
    current_location = db.worker_locations.find_one(
        {"worker_email": user["email"]},
        {"_id": 0, "latitude": 1, "longitude": 1, "updated_at": 1},
    )
    worker_lat = current_location.get("latitude") if current_location else None
    worker_lng = current_location.get("longitude") if current_location else None
    geofence_status = build_worker_geofence_snapshot(user["email"], assigned_pickups, worker_lat, worker_lng)

    return jsonify(
        {
            "assignment": {
                "route_code": first.get("route_code"),
                "team_code": first.get("team_code"),
                "eta_end": first.get("eta_end"),
                "total_bins": total,
                "completed": completed,
                "pending": assigned,
            },
            "pickups": pickups,
            "ai_predictions": build_ai_predictions(assigned_pickups, 5),
            "notifications": notifications,
            "geofence_status": geofence_status,
            "current_location": current_location or {},
            "optimization": "priority_nearest",
            "auto_sensor_completed": sensor_auto_completed,
            "map_center": DEFAULT_CITY_CENTER,
        }
    )


@app.get("/api/dashboard/user")
def user_dashboard():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "user":
        return jsonify({"error": "Forbidden"}), 403

    advance_bin_fill_levels()
    bins = list(
        db.bins.find(
            {},
            {
                "_id": 0,
                "code": 1,
                "zone": 1,
                "fill_percent": 1,
                "predicted_full_min": 1,
                "sensor_status": 1,
                "latitude": 1,
                "longitude": 1,
                "updated_at": 1,
            },
        )
    )
    bins.sort(key=lambda row: row.get("fill_percent", 0), reverse=True)

    total_bins = len(bins)
    cleanliness_score = (
        round(
            sum(max(0, 100 - int(row.get("fill_percent", 0))) for row in bins) / total_bins
        )
        if total_bins
        else 0
    )
    overflow_risk = sum(1 for row in bins if row.get("fill_percent", 0) >= 90)
    area_waste_level = "High" if cleanliness_score < 60 else "Medium" if cleanliness_score < 80 else "Low"

    recent_issues = list(
        db.user_issues.find(
            {"user_email": user["email"]},
            {"_id": 0, "issue_id": 1, "issue_type": 1, "status": 1, "created_at": 1},
        )
        .sort("created_at", -1)
        .limit(5)
    )
    recent_notifications = list(
        db.user_notifications.find(
            {"user_email": user["email"]},
            {"_id": 0, "message": 1, "created_at": 1},
        )
        .sort("created_at", -1)
        .limit(5)
    )

    if not recent_notifications:
        recent_notifications = [
            {"message": "System online: live bin updates active.", "created_at": utc_iso_now()},
            {"message": "Use Report Issue to alert municipal team instantly.", "created_at": utc_iso_now()},
        ]

    return jsonify(
        {
            "profile": {
                "name": user["name"],
                "email": user["email"],
                "role": user["role"],
                "user_id": f"USR-{user['email'].split('@')[0][:8].upper()}",
                "area": "Amravati City",
                "contact": user["email"],
            },
            "map_center": DEFAULT_CITY_CENTER,
            "bins": [
                {
                    "code": row.get("code"),
                    "zone": row.get("zone"),
                    "fill_percent": row.get("fill_percent"),
                    "status": derive_bin_status(int(row.get("fill_percent", 0))),
                    "predicted_full_min": row.get("predicted_full_min"),
                    "ai_confidence": row.get("ai_confidence"),
                    "sensor_status": row.get("sensor_status"),
                    "latitude": row.get("latitude"),
                    "longitude": row.get("longitude"),
                    "updated_at": row.get("updated_at"),
                }
                for row in bins
            ],
            "cleanliness": {
                "score": cleanliness_score,
                "area_waste_level": area_waste_level,
                "overflow_risk_count": overflow_risk,
            },
            "notifications": recent_notifications,
            "recent_issues": recent_issues,
        }
    )


@app.get("/api/user/issues")
def user_issue_history():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "user":
        return jsonify({"error": "Forbidden"}), 403

    issues = list(
        db.user_issues.find(
            {"user_email": user["email"]},
            {"_id": 0, "issue_id": 1, "issue_type": 1, "description": 1, "bin_code": 1, "status": 1, "created_at": 1},
        ).sort("created_at", -1)
    )
    return jsonify({"complaints": issues})


@app.get("/api/bins/<bin_code>/history")
def bin_history(bin_code):
    user, error = require_user()
    if error:
        return error
    if user["role"] not in {"admin", "worker", "user"}:
        return jsonify({"error": "Forbidden"}), 403

    safe_code = str(bin_code or "").strip().upper()
    if not safe_code:
        return jsonify({"error": "Invalid bin code"}), 400

    limit_raw = request.args.get("limit", "24")
    try:
        limit = max(6, min(96, int(limit_raw)))
    except Exception:
        limit = 24

    rows = list(
        db.bin_fill_history.find(
            {"bin_code": safe_code},
            {"_id": 0, "recorded_at": 1, "fill_percent": 1},
        )
        .sort("recorded_at", -1)
        .limit(limit)
    )
    rows.reverse()

    points = []
    for row in rows:
        dt = parse_iso_datetime(row.get("recorded_at", ""))
        local_dt = to_local(dt)
        fill = row.get("fill_percent")
        if not local_dt or not isinstance(fill, (int, float)):
            continue
        points.append(
            {
                "label": local_dt.strftime("%H:%M"),
                "value": int(clamp_number(fill, 0, 100)),
                "recorded_at": local_dt.isoformat(),
            }
        )

    bin_doc = db.bins.find_one(
        {"code": safe_code},
        {"_id": 0, "code": 1, "zone": 1, "fill_percent": 1, "predicted_full_min": 1, "trend_per_hour": 1},
    )
    if not bin_doc:
        return jsonify({"error": "Bin not found"}), 404

    if len(points) < 2:
        now_dt = local_now()
        current_fill = int(clamp_number(bin_doc.get("fill_percent", 0) or 0, 0, 100))
        trend = float(bin_doc.get("trend_per_hour", 3.0) or 3.0)
        synthetic = []
        for i in range(7, -1, -1):
            dt = now_dt - timedelta(minutes=i * 30)
            val = int(clamp_number(current_fill - (trend * (i * 0.5)), 0, 100))
            synthetic.append({"label": dt.strftime("%H:%M"), "value": val, "recorded_at": dt.isoformat()})
        points = synthetic

    return jsonify(
        {
            "bin_code": safe_code,
            "zone": bin_doc.get("zone"),
            "current_fill": int(clamp_number(bin_doc.get("fill_percent", 0) or 0, 0, 100)),
            "predicted_full_min": bin_doc.get("predicted_full_min"),
            "history": points,
        }
    )


@app.post("/api/user/issues")
def user_report_issue():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "user":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    issue_type = str(payload.get("issue_type", "")).strip()
    description = str(payload.get("description", "")).strip()
    bin_code = str(payload.get("bin_code", "")).strip() or None
    image_url = str(payload.get("image_url", "")).strip() or None

    allowed_types = {"Overflowing Bin", "Garbage on Road", "Damaged Bin"}
    if issue_type not in allowed_types:
        return jsonify({"error": "Invalid issue type"}), 400
    if not description:
        return jsonify({"error": "Description is required"}), 400

    now = utc_iso_now()
    issue_id = f"CMP-{secrets.token_hex(3).upper()}"
    db.user_issues.insert_one(
        {
            "issue_id": issue_id,
            "user_email": user["email"],
            "issue_type": issue_type,
            "description": description,
            "bin_code": bin_code,
            "image_url": image_url,
            "status": "Pending",
            "created_at": now,
        }
    )
    db.user_notifications.insert_one(
        {
            "user_email": user["email"],
            "message": f"Complaint {issue_id} submitted successfully.",
            "created_at": now,
        }
    )
    return jsonify({"ok": True, "issue_id": issue_id, "message": "Issue reported successfully"})


@app.post("/api/worker/tasks/complete")
def complete_worker_task():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "worker":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    bin_code = str(payload.get("bin_code", "")).strip()
    if not bin_code:
        return jsonify({"error": "bin_code is required"}), 400

    result = complete_bin_for_worker(user, bin_code, source="manual")
    if not result.get("ok"):
        return jsonify({"error": result.get("error", "Assigned task not found")}), 404
    return jsonify(
        {
            "ok": True,
            "message": result.get("message", f"{bin_code} marked as collected"),
            "auto_assigned": result.get("auto_assigned"),
        }
    )


@app.post("/api/worker/bins/report-sensor")
def report_sensor_issue():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "worker":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    bin_code = str(payload.get("bin_code", "")).strip()
    if not bin_code:
        return jsonify({"error": "bin_code is required"}), 400

    task = db.worker_tasks.find_one(
        {
            "worker_email": user["email"],
            "bin_code": bin_code,
        }
    )
    if not task:
        return jsonify({"error": "Bin not assigned to this worker"}), 404

    db.bins.update_one(
        {"code": bin_code},
        {"$set": {"sensor_status": "calibration", "updated_at": utc_iso_now()}},
    )
    create_worker_notification(
        user["email"],
        "Sensor Issue Reported",
        f"Calibration request raised for {bin_code}.",
        bin_code=bin_code,
        priority="High",
    )
    return jsonify({"ok": True, "message": f"Sensor issue reported for {bin_code}"})


@app.post("/api/worker/location/ping")
def worker_location_ping():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "worker":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    lat = payload.get("latitude")
    lng = payload.get("longitude")
    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return jsonify({"error": "latitude and longitude are required"}), 400
    if lat < -90 or lat > 90 or lng < -180 or lng > 180:
        return jsonify({"error": "Invalid latitude/longitude range"}), 400

    now = utc_iso_now()
    db.worker_locations.update_one(
        {"worker_email": user["email"]},
        {
            "$set": {
                "worker_email": user["email"],
                "worker_name": user["name"],
                "latitude": lat,
                "longitude": lng,
                "updated_at": now,
            }
        },
        upsert=True,
    )

    auto_assigned = auto_assign_nearby_bin(user, lat, lng)
    geofence_rows, events = evaluate_worker_geofence(user, lat, lng)
    sensor_auto_result = auto_complete_bins_by_sensor_empty()
    sensor_auto_completed = sensor_auto_result.get("completed", [])
    sensor_auto_assigned = sensor_auto_result.get("auto_assigned", [])
    auto_completed = auto_complete_bins_by_geofence(user, geofence_rows)
    auto_assigned_after_completion = [
        row.get("auto_assigned")
        for row in auto_completed
        if isinstance(row, dict) and row.get("auto_assigned")
    ] + sensor_auto_assigned
    inside_count = sum(1 for row in geofence_rows if row.get("inside"))
    nearest = None
    if geofence_rows:
        nearest = min(
            geofence_rows,
            key=lambda row: row.get("distance_m") if isinstance(row.get("distance_m"), (int, float)) else 999999,
        )

    return jsonify(
        {
            "ok": True,
            "location": {"latitude": lat, "longitude": lng, "updated_at": now},
            "geofence": {
                "active_count": len(geofence_rows),
                "inside_count": inside_count,
                "events": events,
                "nearest_bin": nearest,
            },
            "auto_assigned": auto_assigned,
            "auto_completed": auto_completed,
            "auto_sensor_completed": sensor_auto_completed,
            "auto_assigned_after_completion": auto_assigned_after_completion,
        }
    )


@app.post("/api/admin/tasks/assign")
def admin_assign_task():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    worker_email = str(payload.get("worker_email", "")).strip().lower()
    bin_code = str(payload.get("bin_code", "")).strip()

    if not worker_email or not bin_code:
        return jsonify({"error": "worker_email and bin_code are required"}), 400

    worker = db.users.find_one({"email": worker_email, "role": "worker"})
    if not worker:
        return jsonify({"error": "Worker account not found"}), 404

    bin_doc = db.bins.find_one({"code": bin_code})
    if not bin_doc:
        return jsonify({"error": "Bin not found"}), 404

    existing_assigned = db.worker_tasks.find_one({"bin_code": bin_code, "status": "Assigned"})
    if existing_assigned:
        return jsonify({"error": f"{bin_code} is already assigned"}), 409

    latest_worker_task = db.worker_tasks.find_one(
        {"worker_email": worker_email},
        sort=[("_id", -1)],
    )
    route_code = latest_worker_task.get("route_code", "W-07") if latest_worker_task else "W-07"
    team_code = latest_worker_task.get("team_code", "Team 2") if latest_worker_task else "Team 2"
    eta_end = latest_worker_task.get("eta_end", "17:40") if latest_worker_task else "17:40"

    db.worker_tasks.insert_one(
        {
            "worker_email": worker_email,
            "route_code": route_code,
            "team_code": team_code,
            "eta_end": eta_end,
            "bin_code": bin_code,
            "distance_km": 1.0,
            "priority": derive_priority(bin_doc.get("fill_percent", 0)),
            "status": "Assigned",
            "created_at": utc_iso_now(),
        }
    )
    priority = derive_priority(bin_doc.get("fill_percent", 0))
    create_worker_notification(
        worker_email,
        "New Bin Assigned",
        f"{bin_code} in {bin_doc.get('zone', 'assigned zone')} is assigned to you ({priority} priority).",
        bin_code=bin_code,
        priority=priority,
    )

    return jsonify({"ok": True, "message": f"{bin_code} assigned to {worker_email}"})


@app.post("/api/admin/bins/remove")
def admin_remove_bin():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    payload = request.get_json(silent=True) or {}
    bin_code = str(payload.get("bin_code", "")).strip()
    if not bin_code:
        return jsonify({"error": "bin_code is required"}), 400

    bin_doc = db.bins.find_one({"code": bin_code})
    if not bin_doc:
        return jsonify({"error": "Bin not found"}), 404

    db.bins.delete_one({"code": bin_code})
    task_result = db.worker_tasks.delete_many({"bin_code": bin_code})
    db.worker_geofence_state.delete_many({"bin_code": bin_code})
    db.user_issues.update_many({"bin_code": bin_code}, {"$set": {"bin_code": None}})

    create_admin_notification(
        "Bin Removed",
        f"Bin {bin_code} removed by admin.",
        bin_code=bin_code,
        priority="Info",
        worker_email=user["email"],
    )

    return jsonify(
        {
            "ok": True,
            "message": f"{bin_code} removed successfully.",
            "removed_tasks": task_result.deleted_count,
        }
    )


@app.get("/api/admin/analytics/date")
def admin_analytics_date():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    date_value = str(request.args.get("date", "")).strip()
    payload = build_admin_date_analytics(date_value)
    if payload is None:
        return jsonify({"error": "Invalid date format. Use YYYY-MM-DD"}), 400
    return jsonify(payload)


@app.get("/api/admin/analytics/period")
def admin_analytics_period():
    user, error = require_user()
    if error:
        return error
    if user["role"] != "admin":
        return jsonify({"error": "Forbidden"}), 403

    date_value = str(request.args.get("date", "")).strip()
    mode = str(request.args.get("mode", "")).strip().lower()
    payload = build_admin_period_analytics(date_value, mode)
    if payload is None:
        return jsonify({"error": "Invalid params. Use date=YYYY-MM-DD and mode=week|month|year"}), 400
    return jsonify(payload)


if __name__ == "__main__":
    init_db()
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, debug=False, use_reloader=False)

