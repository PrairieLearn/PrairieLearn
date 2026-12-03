"""Generate dataset values and workbook bytes independently of PrairieLearn hooks."""

import hashlib
import io
import random
import statistics as stats
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from typing import Literal, TypedDict, cast

type DatasetName = Literal["orchard", "retail"]
type CellValue = str | int | float | None


class Spreadsheet(TypedDict):
    title: str
    headers: list[str]
    rows: list[list[CellValue]]


class DropdownChoice(TypedDict):
    ans: str
    tag: str


type PromptValue = str | int | float | list[DropdownChoice]
type QuestionPrompts = dict[str, PromptValue]
type DatasetResult = tuple[Spreadsheet, dict[str, QuestionPrompts], dict[str, float]]


ORCHARDS: list[str] = [
    "Illini Orchard",
    "Go Big Orchard",
    "Crisp and Delish Apples",
    "Lincoln Apples",
    "A to Z Apples by Alma",
    "Fall Festival Orchards",
    "Gukasian Farms",
    "Just-in Time Apples",
    "M.M. 360 Degree Orchard and Farm",
    "B.D. Oakwood Tree Farm",
    "Autumn Shaw Apples",
    "Jersey Girl Apples",
    "Gacek Harvest Home",
    "Hopeful Apple Farm",
    "Coleman Family Orchard",
    "J.F. Organic Apples Inc.",
]
STORES: list[str] = [
    "IL17",
    "IL18",
    "IL19",
    "WI20",
    "WI21",
    "IA22",
    "IA23",
    "IA24",
    "IA25",
]
MONTHLY_TEMPERATURE: list[float] = [
    27.5,
    30.5,
    41.4,
    53.5,
    63.8,
    72.2,
    75.3,
    74.3,
    68.3,
    56.0,
    43.5,
    32.0,
]
MONTHLY_RAINFALL: list[float] = [
    2.8,
    2.5,
    3.3,
    4.6,
    4.9,
    4.3,
    3.8,
    3.1,
    3.1,
    3.4,
    3.3,
    2.8,
]
FILENAMES: dict[DatasetName, str] = {
    "orchard": "analytics_exam.xlsx",
    "retail": "badm210_mp02.xlsx",
}


def _dropdown(correct: str) -> list[DropdownChoice]:
    return [
        {"ans": answer, "tag": str(answer == correct).lower()}
        for answer in ("Directive", "Multiplicative", "Qualitative", "Quantitative")
    ]


def _season(day: date) -> str:
    boundary = (day.month, day.day)
    if boundary >= (12, 21) or boundary < (3, 21):
        return "Winter"
    if boundary < (6, 21):
        return "Spring"
    if boundary < (9, 21):
        return "Summer"
    return "Fall"


def _orchard(rng: random.Random) -> DatasetResult:
    """Adapted from EX01_3DS_Excel, including shuffled measure columns."""
    days = round(rng.uniform(22, 31))
    apples_per_bushel = round(rng.uniform(101, 138))
    measure_headers = rng.sample(
        ["Apples Sold", "Number of Visitors", "Rainfall Amount (inches)"], 3
    )
    headers = [
        "OrchardID",
        "Date",
        "Day of Week",
        "Weekend",
        *measure_headers,
        "Bushels Sold",
        "z-Score",
    ]
    rows: list[list[CellValue]] = []
    apples: list[int] = []
    visitors: list[int] = []
    rainfall: list[float] = []
    for index, orchard in enumerate(ORCHARDS):
        for offset in range(1, days):
            day = date(2026, 8, 31) + timedelta(days=offset)
            weekend = int(day.weekday() >= 5)
            rain_max = MONTHLY_RAINFALL[day.month - 1] / 30 * 8
            rain = max(0, round(rng.uniform(-4 * rain_max, rain_max), 2))
            apples_per_visitor = round(rng.uniform(5, 25), 2)
            sold = max(
                0,
                round(
                    rng.uniform(6000, 9000) * index * 0.05
                    + rng.uniform(1500, 2500) * weekend
                    - 1200 * rain
                ),
            )
            visit = round(sold / apples_per_visitor)
            measures = {
                "Apples Sold": sold,
                "Number of Visitors": visit,
                "Rainfall Amount (inches)": rain,
            }
            rows.append([
                orchard,
                day.isoformat(),
                day.strftime("%A"),
                weekend,
                *(measures[header] for header in measure_headers),
                None,
                None,
            ])
            apples.append(sold)
            visitors.append(visit)
            rainfall.append(rain)

    orchard = rng.choice(ORCHARDS[:10])
    check_day = rng.choice(["2026-09-05", "2026-09-06", "2026-09-12", "2026-09-19"])
    check_index = next(
        i for i, row in enumerate(rows) if row[:2] == [orchard, check_day]
    )
    variable = rng.choice([
        "OrchardID",
        "Day of Week",
        "Apples Sold",
        "Number of Visitors",
        "Rainfall Amount (inches)",
    ])
    percentile = rng.choice([40, 60, 70, 80, 90])
    prompts: dict[str, QuestionPrompts] = {
        "datatype": {
            "column_datatype": variable,
            "datatype_dropdown": _dropdown(
                "Qualitative"
                if variable in ("OrchardID", "Day of Week")
                else "Quantitative"
            ),
        },
        "bushelscheck": {
            "applesperbushel": apples_per_bushel,
            "orchardidcheck": orchard,
            "datecheckformat": date.fromisoformat(check_day).strftime("%m/%d/%Y"),
        },
        "zscorecheck": {
            "orchardidcheck": orchard,
            "datecheckformat": date.fromisoformat(check_day).strftime("%m/%d/%Y"),
        },
        "valuepercentile": {"random_percentile": percentile},
    }
    answers: dict[str, float] = {
        "n": len(rows),
        "max": max(apples),
        "average": round(stats.mean(apples), 2),
        "rangerainfall": max(rainfall) - min(rainfall),
        "varrainfall": stats.variance(rainfall),
        "bushelscheck": apples[check_index] / apples_per_bushel,
        "zscorecheck": (apples[check_index] - stats.mean(apples)) / stats.stdev(apples),
        "covarar": stats.covariance(apples, rainfall),
        "corrar": stats.correlation(apples, rainfall),
        "valuepercentile": stats.quantiles(visitors, n=10, method="inclusive")[
            percentile // 10 - 1
        ],
    }
    return (
        {"title": "Orchard Sales", "headers": headers, "rows": rows},
        prompts,
        answers,
    )


def _retail(rng: random.Random) -> DatasetResult:
    """Adapted from MP02_StatMeasures; retain the taught Celsius factor."""
    weeks = round(rng.uniform(20, 30))
    headers = [
        "StoreID",
        "Date",
        "Season",
        "NumberOnDutyManagers",
        "TempFahrenheit",
        "Weekly Sales $",
        "TempCelcius",
        "z-Score Weekly Sales",
    ]
    rows: list[list[CellValue]] = []
    temperatures: list[float] = []
    sales: list[float] = []
    managers: list[int] = []
    for store in STORES:
        for offset in range(1, weeks):
            day = date(2021, 3, 29) + timedelta(weeks=offset)
            base = MONTHLY_TEMPERATURE[day.month - 1]
            temperature = round(rng.uniform(base - 8, base + 8), 1)
            sale = round(
                rng.uniform(2000, 8000) + 100 * rng.uniform(base - 5, base + 5), 2
            )
            manager = rng.randint(1, 5)
            rows.append([
                store,
                day.isoformat(),
                _season(day),
                manager,
                temperature,
                sale,
                None,
                None,
            ])
            temperatures.append(temperature)
            sales.append(sale)
            managers.append(manager)

    celsius = [(temperature - 32) * 0.5555 for temperature in temperatures]
    mean, stdev = stats.mean(sales), stats.stdev(sales)
    counts = Counter(managers)
    low = any((sale - mean) / stdev < -3 for sale in sales)
    high = any((sale - mean) / stdev > 3 for sale in sales)
    variable = rng.choice(["StoreID", "Season", "TempFahrenheit", "Weekly Sales $"])
    percentile = rng.choice([30, 40, 60, 70, 80, 90])
    q25, q75 = round(rng.uniform(83, 114)), round(rng.uniform(135, 165))
    prompts: dict[str, QuestionPrompts] = {
        "datatype": {
            "column_datatype": variable,
            "datatype_dropdown": _dropdown(
                "Qualitative" if variable in ("StoreID", "Season") else "Quantitative"
            ),
        },
        "mode": {
            f"mode{i}": str(i > 0 and counts[i] == max(counts.values())).lower()
            for i in range(6)
        },
        "celcius": {
            "checkcelciusstoreid": cast(str, rows[24][0]),
            "checkcelciusdate": date.fromisoformat(cast(str, rows[24][1])).strftime(
                "%m/%d/%Y"
            ),
        },
        "zscore": {
            "checkzscorestoreid": cast(str, rows[74][0]),
            "checkzscoredate": date.fromisoformat(cast(str, rows[74][1])).strftime(
                "%m/%d/%Y"
            ),
        },
        "outlier": {
            "outliers_none": str(not (low or high)).lower(),
            "outliers_high": str(high and not low).lower(),
            "outliers_low": str(low and not high).lower(),
            "outliers_both": str(low and high).lower(),
        },
        "valuepercentile": {"random_percentile": percentile},
        "iqr": {"iqr25": q25, "iqr75": q75},
    }
    answers: dict[str, float] = {
        "df": len(rows) - 1,
        "maxweeklysales": max(sales),
        "minweeklysales": min(sales),
        "average": round(mean, 2),
        "mediantemp": stats.median(temperatures),
        "rangeweeklysales": max(sales) - min(sales),
        "varweeklysales": stats.variance(sales),
        "stdevweeklysales": stdev,
        "celcius": celsius[24],
        "zscore": (sales[74] - mean) / stdev,
        "covarf": stats.covariance(temperatures, sales),
        "corrf": stats.correlation(temperatures, sales),
        "covarc": stats.covariance(celsius, sales),
        "corrc": stats.correlation(celsius, sales),
        "valuepercentile": stats.quantiles(sales, n=10, method="inclusive")[
            percentile // 10 - 1
        ],
        "iqr": q75 - q25,
    }
    return {"title": "Retail Sales", "headers": headers, "rows": rows}, prompts, answers


def generate_dataset(dataset: DatasetName, seed: int) -> DatasetResult:
    """Return the spreadsheet, prompts by question, and numerical answers by name."""
    # Namespace datasets and version the algorithm without process-random hash().
    digest = hashlib.sha256(
        f"badm210.sharedCache.v1:{dataset}:{seed}".encode()
    ).digest()
    rng = random.Random(int.from_bytes(digest, "big"))
    return {"orchard": _orchard, "retail": _retail}[dataset](rng)


def build_workbook(spreadsheet: Spreadsheet, dataset_key: str) -> bytes:
    """Return XLSX bytes for spreadsheet title/headers/rows and its dataset key."""
    # Use the same workbook library already used throughout this course.
    import openpyxl
    from openpyxl.styles import Alignment, Color, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.worksheet.worksheet import Worksheet

    wb = openpyxl.Workbook()
    info = cast(Worksheet, wb.active)
    info.title = "Unique Student Info"
    info.append(["Business Analytics spreadsheet"])
    info.append(["Dataset", spreadsheet["title"]])
    info.append(["Assessment dataset key", dataset_key])
    info.append(["Use this workbook for every question in its assessment zone."])
    info.append([
        (
            "Show your work in the data sheet or Student Workspace. "
            "No upload is required."
        )
    ])
    info.column_dimensions["A"].width = 90
    info.column_dimensions["B"].width = 28
    info.protection.sheet = True
    info.protection.password = "badm210"
    ws = cast(Worksheet, wb.create_sheet(spreadsheet["title"]))
    ws.append(spreadsheet["headers"])
    for row in spreadsheet["rows"]:
        values: list[CellValue | datetime] = list(row)
        values[1] = datetime.fromisoformat(cast(str, row[1]))
        ws.append(values)
    for index, header in enumerate(spreadsheet["headers"], 1):
        letter = get_column_letter(index)
        width = max(len(header) + 3, 16)
        if index == 1:
            width = max(
                width, max(len(cast(str, row[0])) for row in spreadsheet["rows"]) + 2
            )
        ws.column_dimensions[letter].width = width
        cell = ws.cell(1, index)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor=Color(rgb="203864"))
        cell.alignment = Alignment(vertical="center")
        number_format = "#,##0"
        if header == "Date":
            number_format = "mm/dd/yyyy"
        elif header == "TempFahrenheit":
            number_format = "0.0"
        elif header == "Rainfall Amount (inches)":
            number_format = "0.00"
        elif header == "Weekly Sales $":
            number_format = '"$"#,##0.00'
        elif header in (
            "Bushels Sold",
            "z-Score",
            "TempCelcius",
            "z-Score Weekly Sales",
        ):
            number_format = "0.000"
        for cells in ws.iter_rows(min_row=2, min_col=index, max_col=index):
            cells[0].number_format = number_format
    ws.row_dimensions[1].height = 25
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions
    wb.create_sheet("Student Workspace")
    # Avoid download-time metadata changing the workbook's identity.
    wb.properties.created = datetime(2026, 1, 1, tzinfo=UTC)
    wb.properties.modified = datetime(2026, 1, 1, tzinfo=UTC)
    stream = io.BytesIO()
    wb.save(stream)
    return stream.getvalue()
