# main.py - RetailInsight: demand forecast + stockout risk (FastAPI + MySQL)
#
# Run with:   python -m uvicorn main:app --reload
# Needs:      demand_model.pkl (made by model.ipynb), the frontend/ folder,
#             and a MySQL database (set DATABASE_URL). Without DATABASE_URL it uses a
#             small local SQLite file so you can still test on your laptop.

import math
import os
import random
import datetime as dt
from contextlib import asynccontextmanager
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import (Boolean, Column, DateTime, Float, Integer, MetaData, String, Table,
                        create_engine, delete, func, insert, select, update)
from sqlalchemy.exc import SQLAlchemyError

BASE = Path(__file__).parent

# ---------------------------------------------------------------
# 1. Load the saved model (created by model.ipynb)
# ---------------------------------------------------------------
package = joblib.load(BASE / "demand_model.pkl")

total_model = package["total_model"]          # predicts the 4-week total (as a ratio to normal demand)
weekly_models = package["weekly_models"]      # 4 models: demand of week 1, 2, 3, 4
FEATURES = package["features"]
PRODUCTS = package["products"]

LAST_WEEK = dt.date.fromisoformat(package["last_week"])          # last full week in the data
FORECAST_START = LAST_WEEK + dt.timedelta(days=7)                # first week we predict
SEASON_WEEKS = 8                                                 # peak period length


def precompute_forecasts() -> dict:
    """Forecast the next 4 weeks for every product once, when the app starts.
    The weekly numbers are scaled so that they add up to the 4-week total."""
    codes = list(PRODUCTS)
    x = pd.DataFrame([PRODUCTS[c]["features"] for c in codes])[FEATURES]
    avg8 = np.array([PRODUCTS[c]["avg8"] for c in codes])

    total = np.clip(total_model.predict(x), 0, None) * (avg8 + 1)
    shape = np.clip(np.column_stack([m.predict(x) for m in weekly_models]), 0, None)
    shape_sum = shape.sum(axis=1)
    scale = np.where(shape_sum > 0, total / np.where(shape_sum > 0, shape_sum, 1), 0)
    weekly = shape * scale[:, None]
    return {code: weekly[i].tolist() for i, code in enumerate(codes)}


FORECASTS = precompute_forecasts()

# Average selling price of each product (in pounds, the dataset is from a UK shop)
PRICE = {c: max(float(p["features"]["avg_price"]), 0.01) for c, p in PRODUCTS.items()}
DEAD_WEEKS = 4            # no sale for this many weeks = dead stock
CLEARANCE_DISCOUNT = 0.20 # suggested clearance discount


def compute_abc():
    """ABC classes: A = products that bring 80% of the forecast sales money, B = next 15%, C = last 5%."""
    revenue = {c: sum(FORECASTS[c]) * PRICE[c] for c in PRODUCTS}
    total = sum(revenue.values()) or 1.0
    classes, before = {}, 0.0
    summary = {k: {"count": 0, "share": 0.0} for k in "ABC"}
    for code in sorted(revenue, key=revenue.get, reverse=True):
        label = "A" if before < 0.80 * total else "B" if before < 0.95 * total else "C"
        classes[code] = label
        summary[label]["count"] += 1
        summary[label]["share"] += revenue[code] / total
        before += revenue[code]
    return revenue, classes, summary


REVENUE, ABC, ABC_SUMMARY = compute_abc()

# ---------------------------------------------------------------
# 2. Database (MySQL, for example TiDB Cloud). Two small tables.
# ---------------------------------------------------------------
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
if DB_HOST := os.getenv("DB_HOST", "").strip():
    # Easy way: five separate settings (no special-character problems in the password)
    from sqlalchemy.engine import URL
    DATABASE_URL = URL.create(
        "mysql+pymysql",
        username=os.getenv("DB_USER", ""), password=os.getenv("DB_PASSWORD", ""),
        host=DB_HOST, port=int(os.getenv("DB_PORT", "4000")), database=os.getenv("DB_NAME", "test"),
    )
elif DATABASE_URL.startswith("mysql://"):
    DATABASE_URL = DATABASE_URL.replace("mysql://", "mysql+pymysql://", 1)
if not DATABASE_URL:
    DATABASE_URL = f"sqlite:///{BASE / 'retailinsight_local.db'}"

connect_args = {}
if str(DATABASE_URL).startswith("mysql") and os.getenv("DB_SSL", "1") != "0":
    import certifi                                  # cloud MySQL needs a secure (SSL) connection
    connect_args = {"ssl": {"ca": certifi.where()}}

engine = create_engine(DATABASE_URL, pool_pre_ping=True, pool_recycle=280, connect_args=connect_args)
metadata = MetaData()

stock_items = Table(
    "stock_items", metadata,
    Column("stock_code", String(20), primary_key=True),
    Column("current_stock", Float, nullable=False),
    Column("lead_time_days", Integer, nullable=False),
    Column("is_sample", Boolean, nullable=False, default=True),
    Column("updated_at", DateTime, nullable=False),
)
check_history = Table(
    "check_history", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("stock_code", String(20), nullable=False),
    Column("current_stock", Float, nullable=False),
    Column("lead_time_days", Integer, nullable=False),
    Column("risk", String(10), nullable=False),
    Column("days_left", Float),
    Column("checked_at", DateTime, nullable=False),
)


def now():
    return dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)


def sample_rows() -> list:
    """Starting stock for every product. The dataset has no stock column, so this is sample data:
    stock = recent weekly sales x a random number, and a refill time of 5 to 10 days."""
    rng = random.Random(42)
    rows = []
    for code, product in PRODUCTS.items():
        weekly = max(sum(FORECASTS[code]) / 4, 1.0)
        rows.append({
            "stock_code": code,
            "current_stock": float(max(5, round(weekly * rng.uniform(0.4, 3.5)))),
            "lead_time_days": rng.randint(5, 10),
            "is_sample": True,
            "updated_at": now(),
        })
    return rows


def seed_sample_stock(force: bool = False):
    with engine.begin() as conn:
        if force:
            conn.execute(delete(stock_items))
        elif conn.execute(select(func.count()).select_from(stock_items)).scalar():
            return
        rows = sample_rows()
        for i in range(0, len(rows), 500):
            conn.execute(insert(stock_items), rows[i:i + 500])


@asynccontextmanager
async def lifespan(app):
    try:
        metadata.create_all(engine)
        seed_sample_stock()
    except Exception as error:            # the prediction API still works without the database
        print("WARNING: database is not ready:", error)
    yield


app = FastAPI(
    title="RetailInsight - Retail Demand and Stockout Risk API",
    description="Predicts the next 4 weeks of demand for a product and warns the shop owner about stockout risk.",
    version="3.0",
    lifespan=lifespan
)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(SQLAlchemyError)
async def database_error(request, error):
    return JSONResponse(
        status_code=503,
        content={"detail": "The database is not connected. Check DATABASE_URL and try again."}
    )


# ---------------------------------------------------------------
# 3. Input formats
# ---------------------------------------------------------------
class StockInput(BaseModel):
    stock_code: str = Field(..., description="Product code, for example 85123A")
    current_stock: float = Field(..., ge=0, description="Units available in the shop now")
    lead_time_days: int = Field(7, ge=1, le=90, description="Days needed to refill the stock")

    model_config = {
        "json_schema_extra": {
            "example": {"stock_code": "85123A", "current_stock": 400, "lead_time_days": 7}
        }
    }


# ---------------------------------------------------------------
# 4. Helper functions (forecast and stockout rule)
# ---------------------------------------------------------------
def get_product(stock_code: str):
    code = stock_code.strip().upper()
    product = PRODUCTS.get(code)
    if product is None:
        raise HTTPException(
            status_code=404,
            detail=f"Product '{stock_code}' not found. Use GET /products to see valid codes."
        )
    return code, product


def days_until_stockout(weekly_preds: list, stock: float, max_days: int = 90):
    """Day number when the stock reaches zero. The last week level is repeated after the forecast."""
    remaining = stock
    for day in range(max_days):
        week = min(day // 7, len(weekly_preds) - 1)
        daily = weekly_preds[week] / 7
        if daily <= 0:
            continue
        if remaining <= daily:
            return day + remaining / daily
        remaining -= daily
    return None


def demand_over_days(weekly_preds: list, days: int) -> float:
    total = 0.0
    for day in range(days):
        week = min(day // 7, len(weekly_preds) - 1)
        total += weekly_preds[week] / 7
    return total


def risk_from_days(days_left, lead_days: int) -> str:
    # HIGH if stock ends before the refill arrives,
    # MEDIUM if less than 50% cushion is left, otherwise LOW
    if days_left is None:
        return "LOW"
    if days_left < lead_days:
        return "HIGH"
    if days_left < 1.5 * lead_days:
        return "MEDIUM"
    return "LOW"


def build_message(risk: str, days_left, lead_days: int) -> str:
    if days_left is None:
        left = "more than 90 days"
    else:
        n = round(days_left)
        left = f"about {n} {'day' if n == 1 else 'days'}"
    refill = f"{lead_days} {'day' if lead_days == 1 else 'days'}"
    if risk == "HIGH":
        return f"Order now. Stock lasts {left} but refill takes {refill}."
    if risk == "MEDIUM":
        return f"Order soon. Stock lasts {left}, only a small cushion over the {refill} refill time."
    return f"Stock looks safe for now (lasts {left})."


def reorder_quantity(weekly_preds: list, stock: float, lead_days: int, risk: str) -> int:
    # no order is needed when the risk is LOW
    if risk == "LOW":
        return 0
    # otherwise order enough for the refill time + 1 more week, with a 50% cushion
    need = 1.5 * demand_over_days(weekly_preds, lead_days + 7)
    return max(0, math.ceil(need - stock))


def assess(weekly: list, stock: float, lead_days: int) -> dict:
    """Apply the stockout rule to a forecast."""
    days_left = days_until_stockout(weekly, stock)
    risk = risk_from_days(days_left, lead_days)

    order_by = None
    if days_left is not None:
        order_day = max(0, math.floor(days_left - lead_days))
        order_by = str(FORECAST_START + dt.timedelta(days=order_day))

    return {
        "days_left": days_left,
        "risk": risk,
        "order_by": order_by,
        "reorder": reorder_quantity(weekly, stock, lead_days, risk),
        "message": build_message(risk, days_left, lead_days),
    }


def season_message(product: dict):
    if not product["seasonal"]:
        return {"seasonal": False, "message": "No clear season found for this product."}

    # peak period start (from last year's pattern), moved to the year of the forecast
    start = dt.date(FORECAST_START.year, 1, 1) + dt.timedelta(days=product["peak_start_doy"] - 1)
    end = start + dt.timedelta(weeks=SEASON_WEEKS)
    if end <= FORECAST_START:
        start = dt.date(start.year + 1, start.month, min(start.day, 28))
        end = start + dt.timedelta(weeks=SEASON_WEEKS)

    if start <= FORECAST_START < end:
        msg = "Season alert: this product is in its usual peak period now. Keep extra stock ready."
        weeks_away = 0
    else:
        weeks_away = math.ceil((start - FORECAST_START).days / 7)
        if weeks_away <= 8:
            unit = "week" if weeks_away == 1 else "weeks"
            msg = (f"Season alert: this product usually sells best from about {start:%d %b} "
                   f"(in about {weeks_away} {unit}). Prepare extra stock early.")
        else:
            msg = f"Usual peak period starts around {start:%d %b} (about {weeks_away} weeks away). Not near yet."
    return {"seasonal": True, "usual_peak_start": str(start), "weeks_away": weeks_away, "message": msg}


def shop_insights(product: dict) -> list:
    f = product["features"]
    notes = []
    if f["bulk_share"] >= 0.5:
        notes.append("Many big orders: demand can jump suddenly.")
    if f["cancel_rate"] >= 0.1:
        notes.append("High return/cancel rate: real demand may be lower than sales.")
    if f["repeat_rate"] >= 0.3:
        notes.append("Loyal buyers: demand is fairly steady.")
    if f["weeks_since_sale"] >= 3:
        notes.append(f"No sale for {int(f['weeks_since_sale'])} weeks: product may be slowing down.")
    return notes


RISK_RANK = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}


def money_extras(code: str, weekly: list, stock: float, lead: int) -> dict:
    """Money view of a product: sales lost if it runs out, ABC class, and cash stuck in dead stock."""
    price = PRICE[code]
    lost_units = max(0, round(demand_over_days(weekly, lead) - stock))   # demand we cannot serve before the refill
    weeks = int(PRODUCTS[code]["features"]["weeks_since_sale"])
    dead = weeks >= DEAD_WEEKS and stock > 0
    return {
        "price": round(price, 2),
        "abc_class": ABC[code],
        "forecast_revenue": round(REVENUE[code]),
        "lost_units": lost_units,
        "money_at_risk": round(lost_units * price),
        "weeks_since_sale": weeks,
        "dead_stock": dead,
        "stuck_cash": round(stock * price) if dead else 0,
    }


def stock_item_view(doc: dict) -> dict:
    """One saved product with its forecast and risk."""
    code = doc["stock_code"]
    product = PRODUCTS[code]
    weekly = FORECASTS[code]
    result = assess(weekly, doc["current_stock"], doc["lead_time_days"])
    return {
        "stock_code": code,
        "description": product["description"],
        "current_stock": doc["current_stock"],
        "lead_time_days": doc["lead_time_days"],
        "next_week": round(weekly[0], 1),
        "next_4_weeks": round(sum(weekly), 1),
        "days_of_stock_left": None if result["days_left"] is None else round(result["days_left"], 1),
        "risk": result["risk"],
        "order_by_date": result["order_by"],
        "reorder_quantity": result["reorder"],
        "message": result["message"],
        "is_sample": bool(doc.get("is_sample", False)),
        **money_extras(code, weekly, doc["current_stock"], doc["lead_time_days"]),
    }


# ---------------------------------------------------------------
# 6. Prediction API
# ---------------------------------------------------------------
@app.get("/api")
def home():
    return {
        "message": "RetailInsight API is running.",
        "endpoints": ["/docs", "/health", "/products", "POST /predict", "POST /forecast", "/stock", "/dashboard"]
    }


@app.get("/health")
def health():
    try:
        with engine.connect() as conn:
            conn.execute(select(1))
        db = {"ok": True, "type": "MySQL" if engine.dialect.name == "mysql" else "SQLite (local test)"}
    except SQLAlchemyError:
        db = {"ok": False, "type": engine.dialect.name}
    return {"status": "ok", "products_available": len(PRODUCTS),
            "data_ends_on": str(LAST_WEEK + dt.timedelta(days=6)), "database": db}


@app.get("/products")
def products(q: str = "", limit: int = 10):
    """Find product codes. Without q, the best-selling products are shown."""
    q = q.strip().lower()
    items = [(code, p) for code, p in PRODUCTS.items()
             if q in p["description"].lower() or q in code.lower()]
    items.sort(key=lambda item: sum(FORECASTS[item[0]]), reverse=True)
    return [{"stock_code": code, "description": p["description"]} for code, p in items[:max(1, min(limit, 50))]]


@app.get("/products/{stock_code}/history")
def history(stock_code: str):
    """Sales of the last 4 weeks and the forecast of the next 4 weeks (for the chart)."""
    code, product = get_product(stock_code)
    f = product["features"]
    past = [f["lag4"], f["lag3"], f["lag2"], f["lag1"]]
    past_weeks = [LAST_WEEK - dt.timedelta(weeks=3 - i) for i in range(4)]
    future = FORECASTS[code]
    return {
        "stock_code": code,
        "description": product["description"],
        "past": [{"week_starts": str(d), "units": round(u, 1)} for d, u in zip(past_weeks, past)],
        "forecast": [{"week_starts": str(FORECAST_START + dt.timedelta(weeks=i)), "units": round(u, 1)}
                     for i, u in enumerate(future)],
    }


@app.post("/predict")
def predict(data: StockInput):
    code, product = get_product(data.stock_code)

    weekly = FORECASTS[code]
    result = assess(weekly, data.current_stock, data.lead_time_days)

    try:                                    # remember this check for "Recent checks" (never breaks the answer)
        with engine.begin() as conn:
            conn.execute(insert(check_history).values(
                stock_code=code, current_stock=data.current_stock, lead_time_days=data.lead_time_days,
                risk=result["risk"], days_left=result["days_left"], checked_at=now()))
    except SQLAlchemyError:
        pass

    return {
        "stock_code": code,
        "description": product["description"],
        "predicted_demand_next_week": round(weekly[0], 1),
        "predicted_demand_next_4_weeks": round(sum(weekly), 1),
        "current_stock": data.current_stock,
        "days_of_stock_left": None if result["days_left"] is None else round(result["days_left"], 1),
        "lead_time_days": data.lead_time_days,
        "stockout_risk": result["risk"],
        "suggested_reorder_quantity": result["reorder"],
        "message": result["message"],
        "shop_insights": shop_insights(product),
        **money_extras(code, weekly, data.current_stock, data.lead_time_days)
    }


def forecast_view(code: str, product: dict, stock: float, lead: int) -> dict:
    preds = [round(p, 1) for p in FORECASTS[code]]
    result = assess(preds, stock, lead)
    return {
        "stock_code": code,
        "description": product["description"],
        "forecast_start": str(FORECAST_START),
        "weekly_forecast": [
            {"week": i + 1, "week_starts": str(FORECAST_START + dt.timedelta(weeks=i)), "predicted_demand": p}
            for i, p in enumerate(preds)
        ],
        "total_demand_4_weeks": round(sum(preds), 1),
        "current_stock": stock,
        "lead_time_days": lead,
        "stockout_in_days": None if result["days_left"] is None else round(result["days_left"], 1),
        "order_by_date": result["order_by"],
        "stockout_risk": result["risk"],
        "suggested_reorder_quantity": result["reorder"],
        "reminder": result["message"],
        "season": season_message(product),
        "shop_insights": shop_insights(product),
        **money_extras(code, FORECASTS[code], stock, lead),
        "note": "Forecast starts after the last date in the dataset. With live shop data it would start from today."
    }


@app.post("/forecast")
def forecast(data: StockInput):
    code, product = get_product(data.stock_code)
    return forecast_view(code, product, data.current_stock, data.lead_time_days)


# ---------------------------------------------------------------
# 7. My Stock (saved in MySQL)
# ---------------------------------------------------------------
def read_stock_rows() -> list:
    with engine.connect() as conn:
        return [dict(r._mapping) for r in conn.execute(select(stock_items))]


SORTS = {
    "code": lambda i: i["stock_code"],
    "name": lambda i: i["description"].lower(),
    "stock": lambda i: i["current_stock"],
    "demand": lambda i: i["next_4_weeks"],
    "reorder": lambda i: i["reorder_quantity"],
    "risk": lambda i: (RISK_RANK[i["risk"]], i["days_of_stock_left"] if i["days_of_stock_left"] is not None else 1e9),
    "class": lambda i: ("ABC".index(i["abc_class"]), -i["forecast_revenue"]),
    "money": lambda i: i["money_at_risk"],
    "stuck": lambda i: i["stuck_cash"],
}


@app.get("/stock")
def list_stock(page: int = 1, page_size: int = 20, q: str = "", risk: str = "ALL",
               sort: str = "risk", direction: str = "asc", abc: str = "ALL", dead: int = 0):
    """All products with their stock, forecast and risk. Search, filter, sort and pages are done here."""
    items = [stock_item_view(d) for d in read_stock_rows() if d["stock_code"] in PRODUCTS]
    q = q.strip().lower()
    if q:
        items = [i for i in items if q in i["stock_code"].lower() or q in i["description"].lower()]
    risk = risk.upper()
    if risk in RISK_RANK:
        items = [i for i in items if i["risk"] == risk]
    if abc.upper() in ("A", "B", "C"):
        items = [i for i in items if i["abc_class"] == abc.upper()]
    if dead:
        items = [i for i in items if i["dead_stock"]]
    items.sort(key=SORTS.get(sort, SORTS["risk"]), reverse=(direction == "desc"))

    page_size = max(1, min(page_size, 100))
    pages = max(1, math.ceil(len(items) / page_size))
    page = max(1, min(page, pages))
    return {"total": len(items), "page": page, "pages": pages,
            "items": items[(page - 1) * page_size: page * page_size]}


@app.post("/stock")
def save_stock(data: StockInput):
    """Save the stock of one product (adds it, or changes it if it is already saved)."""
    code, _ = get_product(data.stock_code)
    values = {"current_stock": data.current_stock, "lead_time_days": data.lead_time_days,
              "is_sample": False, "updated_at": now()}
    with engine.begin() as conn:
        done = conn.execute(update(stock_items).where(stock_items.c.stock_code == code).values(**values))
        if done.rowcount == 0:
            conn.execute(insert(stock_items).values(stock_code=code, **values))
    return stock_item_view({"stock_code": code, **values})


@app.post("/stock/reset-sample")
def reset_sample_stock():
    """Put back the sample starting stock for all products."""
    seed_sample_stock(force=True)
    return {"reset": True, "products": len(PRODUCTS)}


def seasonal_alerts() -> list:
    stock = {r["stock_code"]: r for r in read_stock_rows()}
    alerts = []
    for code, product in PRODUCTS.items():
        if not product["seasonal"]:
            continue
        info = season_message(product)
        if info["weeks_away"] <= 8:
            row = stock.get(code)
            view = forecast_view(code, product, row["current_stock"] if row else 0, row["lead_time_days"] if row else 7)
            view["has_stock"] = row is not None
            alerts.append(view)
    alerts.sort(key=lambda a: (a["season"]["weeks_away"], -a["total_demand_4_weeks"]))
    return alerts


@app.get("/season-alerts")
def season_alerts(limit: int = 12, offset: int = 0):
    alerts = seasonal_alerts()
    limit = max(1, min(limit, 100))
    return {"total": len(alerts), "items": alerts[max(0, offset): max(0, offset) + limit]}


@app.get("/dashboard")
def dashboard():
    rows = [r for r in read_stock_rows() if r["stock_code"] in PRODUCTS]
    views = [stock_item_view(d) for d in rows]
    count = lambda level: sum(1 for i in views if i["risk"] == level)
    urgent = sorted((i for i in views if i["risk"] != "LOW"), key=SORTS["risk"])[:5]
    top = sorted(views, key=lambda i: i["next_4_weeks"], reverse=True)[:8]
    alerts = seasonal_alerts()

    dead = sorted((i for i in views if i["dead_stock"]), key=SORTS["stuck"], reverse=True)
    stuck_total = sum(i["stuck_cash"] for i in dead)
    top_a = sorted((i for i in views if i["abc_class"] == "A"), key=lambda i: i["forecast_revenue"], reverse=True)[:4]
    weekly_totals = [round(sum(w[i] for w in FORECASTS.values())) for i in range(4)]
    with engine.connect() as conn:
        recent = [dict(r._mapping) for r in conn.execute(
            select(check_history).order_by(check_history.c.id.desc()).limit(5))]

    return {
        "products_tracked": len(PRODUCTS),
        "risk": {"high": count("HIGH"), "medium": count("MEDIUM"), "low": count("LOW")},
        "sample_rows": sum(1 for r in rows if r["is_sample"]),
        "total_forecast_4_weeks": sum(weekly_totals),
        "weekly_totals": [{"week_starts": str(FORECAST_START + dt.timedelta(weeks=i)), "units": u}
                          for i, u in enumerate(weekly_totals)],
        "forecast_start": str(FORECAST_START),
        "data_ends_on": str(LAST_WEEK + dt.timedelta(days=6)),
        "urgent": urgent,
        "top_demand": [{"stock_code": i["stock_code"], "description": i["description"],
                        "next_4_weeks": i["next_4_weeks"], "current_stock": i["current_stock"]} for i in top],
        "money_at_risk": sum(i["money_at_risk"] for i in views),
        "money_at_risk_items": sum(1 for i in views if i["money_at_risk"] > 0),
        "abc": {k: {"count": v["count"], "share": round(v["share"] * 100, 1)} for k, v in ABC_SUMMARY.items()},
        "abc_top": [{"stock_code": i["stock_code"], "description": i["description"], "risk": i["risk"],
                     "forecast_revenue": i["forecast_revenue"]} for i in top_a],
        "dead": {
            "count": len(dead), "weeks": DEAD_WEEKS, "stuck_cash": stuck_total,
            "discount": int(CLEARANCE_DISCOUNT * 100),
            "cash_freed": round(stuck_total * (1 - CLEARANCE_DISCOUNT)),
            "top": [{"stock_code": i["stock_code"], "description": i["description"], "weeks": i["weeks_since_sale"],
                     "current_stock": i["current_stock"], "stuck_cash": i["stuck_cash"]} for i in dead[:3]],
        },
        "season_total": len(alerts),
        "season_top": [{"stock_code": a["stock_code"], "description": a["description"],
                        "weeks_away": a["season"]["weeks_away"], "usual_peak_start": a["season"]["usual_peak_start"],
                        "next_4_weeks": a["total_demand_4_weeks"]} for a in alerts[:5]],
        "recent_checks": [{"stock_code": r["stock_code"], "description": PRODUCTS[r["stock_code"]]["description"],
                           "current_stock": r["current_stock"], "risk": r["risk"],
                           "checked_at": str(r["checked_at"])} for r in recent if r["stock_code"] in PRODUCTS],
    }


# ---------------------------------------------------------------
# 9. Model information (numbers from model.ipynb)
# ---------------------------------------------------------------
MODEL_INFO = {
    "data": {
        "rows": 541909, "products": 3079, "weeks": 52,
        "train_rows": 89291, "test_rows": 27711,
        "period": "6 Dec 2010 to 4 Dec 2011",
    },
    "models": [
        {"name": "Simple guess (last 4 weeks)", "r2": 0.579, "mae": 105.5, "wape": 0.535, "chosen": False},
        {"name": "Linear Regression", "r2": 0.263, "mae": 126.18, "wape": 0.640, "chosen": False},
        {"name": "Decision Tree", "r2": 0.570, "mae": 106.59, "wape": 0.541, "chosen": False},
        {"name": "Gradient Boosting", "r2": 0.600, "mae": 107.30, "wape": 0.544, "chosen": False},
        {"name": "Extra Trees", "r2": 0.597, "mae": 102.27, "wape": 0.519, "chosen": False},
        {"name": "Random Forest (tuned)", "r2": 0.601, "mae": 101.46, "wape": 0.515, "chosen": True},
    ],
    "stockout_test": {"accuracy": 0.544, "precision": 0.363, "recall": 0.829, "f1": 0.505},
}


@app.get("/model-info")
def model_info():
    return MODEL_INFO


# ---------------------------------------------------------------
# 10. Web page (the frontend/ folder is served by this same app)
# ---------------------------------------------------------------
app.mount("/", StaticFiles(directory=BASE / "frontend", html=True), name="frontend")
