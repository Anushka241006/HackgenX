import os
import random
import argparse
from datetime import datetime, timedelta, timezone

from pymongo import MongoClient
from werkzeug.security import generate_password_hash


MONGO_URI = os.environ.get("MONGO_URI", "mongodb://localhost:27017")
MONGO_DB_NAME = os.environ.get("MONGO_DB_NAME", "wastetrack")

CENTER_LAT = 20.9374
CENTER_LNG = 77.7796


def utc_iso_now():
    return datetime.now(timezone.utc).isoformat()


def make_bins(count=600):
    random.seed(42)
    bins = []
    now = utc_iso_now()
    zone_letters = ["A", "B", "C", "D", "E", "F"]
    for i in range(1, count + 1):
        zone_letter = zone_letters[(i - 1) % len(zone_letters)]
        zone = f"Zone {zone_letter}"
        serial = ((i - 1) // len(zone_letters)) + 1
        code = f"{zone_letter}-{serial}"
        fill = random.randint(30, 98)
        trend = round(random.uniform(3.2, 9.5), 1)
        predicted = max(25, int((100 - fill) / max(trend, 0.1) * 60))
        sensor = "calibration" if random.random() < 0.08 else "ok"

        # Keep bins around city center for map realism.
        lat = round(CENTER_LAT + random.uniform(-0.03, 0.03), 6)
        lng = round(CENTER_LNG + random.uniform(-0.03, 0.03), 6)

        bins.append(
            {
                "code": code,
                "zone": zone,
                "fill_percent": fill,
                "trend_per_hour": trend,
                "predicted_full_min": predicted,
                "sensor_status": sensor,
                "avg_fill_time_min": random.randint(480, 760),
                "latitude": lat,
                "longitude": lng,
                "updated_at": now,
            }
        )
    return bins


def make_users():
    # Shared demo passwords:
    # admin:  Admin@123
    # worker: Worker@123
    # user:   User@123
    users = [
        {"name": "System Admin", "email": "admin@silentstorm.com", "role": "admin", "password": "Admin@123"},
        {"name": "Rahul Patil", "email": "worker1@silentstorm.com", "role": "worker", "password": "Worker@123"},
        {"name": "Neha More", "email": "worker2@silentstorm.com", "role": "worker", "password": "Worker@123"},
        {"name": "Arjun Kale", "email": "worker3@silentstorm.com", "role": "worker", "password": "Worker@123"},
        {"name": "Priya Shah", "email": "user1@silentstorm.com", "role": "user", "password": "User@123"},
        {"name": "Aman Deshmukh", "email": "user2@silentstorm.com", "role": "user", "password": "User@123"},
    ]
    now = utc_iso_now()
    out = []
    for u in users:
        out.append(
            {
                "name": u["name"],
                "email": u["email"],
                "role": u["role"],
                "password_hash": generate_password_hash(u["password"]),
                "created_at": now,
            }
        )
    return out


def priority_from_fill(fill_percent):
    if fill_percent >= 90:
        return "Critical"
    if fill_percent >= 80:
        return "High"
    return "Medium"


def seed_dataset(bin_count=600):
    client = MongoClient(MONGO_URI)
    db = client[MONGO_DB_NAME]
    now = utc_iso_now()

    db.users.create_index("email", unique=True)
    db.bins.create_index("code", unique=True)

    users = make_users()
    for user in users:
        db.users.update_one({"email": user["email"]}, {"$set": user}, upsert=True)

    bins = make_bins(bin_count)
    valid_codes = {row["code"] for row in bins}
    db.bins.delete_many({"code": {"$nin": list(valid_codes)}})
    for bin_doc in bins:
        db.bins.update_one({"code": bin_doc["code"]}, {"$set": bin_doc}, upsert=True)

    # Rebuild worker tasks from highest fill bins for realistic urgency.
    db.worker_tasks.delete_many({})
    db.worker_geofence_state.delete_many({})
    top_bins = sorted(bins, key=lambda b: b["fill_percent"], reverse=True)[:18]
    workers = ["worker1@silentstorm.com", "worker2@silentstorm.com", "worker3@silentstorm.com"]
    for i, bin_doc in enumerate(top_bins):
        worker_email = workers[i % len(workers)]
        db.worker_tasks.insert_one(
            {
                "worker_email": worker_email,
                "route_code": f"W-{(i % 3) + 1:02d}",
                "team_code": f"Team {(i % 3) + 1}",
                "eta_end": "17:40",
                "bin_code": bin_doc["code"],
                "distance_km": round(0.8 + (i * 0.3), 1),
                "priority": priority_from_fill(bin_doc["fill_percent"]),
                "status": "Completed" if i % 7 == 0 else "Assigned",
                "created_at": now,
            }
        )

    # Demo citizen issues/notifications.
    db.user_issues.delete_many({})
    db.user_notifications.delete_many({})
    db.user_issues.insert_many(
        [
            {
                "issue_id": "CMP-DEMO-001",
                "user_email": "user1@silentstorm.com",
                "issue_type": "Overflowing Bin",
                "description": "Bin is overflowing near market road.",
                "bin_code": top_bins[0]["code"],
                "image_url": None,
                "status": "Pending",
                "created_at": now,
            },
            {
                "issue_id": "CMP-DEMO-002",
                "user_email": "user2@silentstorm.com",
                "issue_type": "Garbage on Road",
                "description": "Garbage spread near bus stand.",
                "bin_code": None,
                "image_url": None,
                "status": "Resolved",
                "created_at": now,
            },
        ]
    )
    db.user_notifications.insert_many(
        [
            {"user_email": "user1@silentstorm.com", "message": "Bin cleaned near your location.", "created_at": now},
            {"user_email": "user1@silentstorm.com", "message": "Complaint CMP-DEMO-001 is under review.", "created_at": now},
            {"user_email": "user2@silentstorm.com", "message": "Complaint CMP-DEMO-002 has been resolved.", "created_at": now},
        ]
    )

    print(f"Demo dataset seeded successfully with {len(bins)} bins across Zone A-F.")
    print("Admin login:  admin@silentstorm.com / Admin@123")
    print("Worker login: worker1@silentstorm.com / Worker@123")
    print("User login:   user1@silentstorm.com / User@123")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Seed SilentStorm demo dataset")
    parser.add_argument("--bins", type=int, default=600, help="Total number of bins (default: 600)")
    args = parser.parse_args()
    seed_dataset(bin_count=max(24, args.bins))
