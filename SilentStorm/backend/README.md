# Waste Track Backend (Step 1)

This backend provides role-based authentication APIs and live dashboard APIs using MongoDB.

## Endpoints

- `POST /api/auth/signup`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/dashboard/admin`
- `GET /api/dashboard/worker`
- `POST /api/admin/tasks/assign`
- `POST /api/worker/tasks/complete`
- `POST /api/worker/bins/report-sensor`
- `GET /api/health`

## Run

```powershell
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
$env:MONGO_URI=\"mongodb://localhost:27017\"
$env:MONGO_DB_NAME=\"wastetrack\"
python app.py
```

Server starts at `http://127.0.0.1:5000`.

## Demo Dataset (No Hardware Needed)

Seed mock data for bins, users, worker tasks, and citizen complaints:

```powershell
cd backend
.venv\Scripts\Activate.ps1
$env:MONGO_URI="mongodb://localhost:27017"
$env:MONGO_DB_NAME="wastetrack"
python seed_demo_dataset.py
# or larger dataset
python seed_demo_dataset.py --bins 1200
```

Demo credentials:
- Admin: `admin@silentstorm.com` / `Admin@123`
- Worker: `worker1@silentstorm.com` / `Worker@123`
- User: `user1@silentstorm.com` / `User@123`

## Notes

- Uses MongoDB database: `wastetrack` (configurable via `MONGO_DB_NAME`)
- Passwords are hashed (`werkzeug.security`)
- Session token expires in 24 hours
