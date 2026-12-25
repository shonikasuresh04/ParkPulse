
const TOTAL_SLOTS = 12;

const bookingForm = document.getElementById("bookingForm");
const vehicleInput = document.getElementById("vehicleNumber");
const message = document.getElementById("message");
const cancelButton = document.getElementById("cancelButton");
const bookButton = document.getElementById("bookButton");

const reservationVehicle = document.getElementById("reservationVehicle");
const reservationDate = document.getElementById("reservationDate");
const entryTime = document.getElementById("entryTime");
const exitTime = document.getElementById("exitTime");
const checkAvailabilityButton = document.getElementById("checkAvailabilityButton");
const confirmReservationButton = document.getElementById("confirmReservationButton");
const reservationMessage = document.getElementById("reservationMessage");
const reservationSlots = document.getElementById("reservationSlots");
const reservationsTable = document.getElementById("reservationsTable");

const navLinks = document.querySelectorAll(".navigation a");
const views = document.querySelectorAll("[data-view]");

let selectedReservationSlot = null;
let availableReservationSlots = [];
let availabilityRequestNumber = 0;


// NAVIGATION

function showView(viewName) {
    const validViews = ["dashboard", "parking", "analytics", "history"];

    if (!validViews.includes(viewName)) {
        viewName = "dashboard";
    }

    views.forEach(view => {
        view.hidden = view.dataset.view !== viewName;
    });

    navLinks.forEach(link => {
        link.classList.toggle(
            "active",
            link.getAttribute("href") === `#${viewName}`
        );
    });

    if (viewName === "analytics") {
        loadAnalytics();
        loadPrediction();
    }

    if (viewName === "history") loadParkingHistory();
    if (viewName === "parking") updateDashboard();

    if (viewName === "dashboard") {
        loadReservations();
        updateDashboard();
        loadPrediction();
    }

    window.scrollTo({ top: 0, behavior: "smooth" });
}

navLinks.forEach(link => {
    link.addEventListener("click", event => {
        event.preventDefault();
        showView(link.getAttribute("href").substring(1));
    });
});

document.querySelectorAll("[data-goto]").forEach(link => {
    link.addEventListener("click", event => {
        event.preventDefault();
        showView(link.dataset.goto);
    });
});


// MESSAGE DISPLAY

function showMessage(text, type) {
    if (!message) return;
    message.textContent = text;
    message.className = `message ${type}`;
}

function clearMessage() {
    if (!message) return;
    message.textContent = "";
    message.className = "message";
}

function showReservationMessage(text, type) {
    if (!reservationMessage) return;
    reservationMessage.textContent = text;
    reservationMessage.className = `message ${type}`;
}

function clearReservationMessage() {
    if (!reservationMessage) return;
    reservationMessage.textContent = "";
    reservationMessage.className = "message";
}


// DATE AND TIME FORMATTING

function formatReservationDate(value) {
    if (!value) return "—";

    const parts = value.split("-");
    if (parts.length !== 3) return value;

    return `${parts[2]}-${parts[1]}-${parts[0]}`;
}

function formatReservationTime(value) {
    if (!value) return "—";

    const parts = value.split(":");
    if (parts.length < 2) return value;

    let hours = Number(parts[0]);
    const minutes = parts[1];
    const period = hours >= 12 ? "PM" : "AM";

    hours = hours % 12 || 12;

    return `${hours}:${minutes} ${period}`;
}

function formatDate(value) {
    if (!value) return "—";

    const parsed = new Date(value.replace(" ", "T") + "Z");

    if (Number.isNaN(parsed.getTime())) return value;

    return parsed.toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}


// PARKING SLOT DISPLAY

function createSlotCard(slot) {
    const card = document.createElement("div");

    card.className = `slot ${slot.occupied ? "occupied" : "available"}`;

    const number = document.createElement("div");
    number.className = "slot-number";
    number.textContent = `SLOT P${slot.id}`;

    const vehicleIcon = document.createElement("div");
    vehicleIcon.className = "slot-vehicle";
    vehicleIcon.textContent = slot.occupied ? "🚗" : "P";

    const status = document.createElement("div");
    status.className = "slot-status";
    status.textContent = slot.occupied ? "OCCUPIED" : "AVAILABLE";

    const details = document.createElement("div");
    details.className = "slot-details";

    if (slot.occupied) {
        details.textContent = slot.vehicle || "Currently occupied";
    } else if (slot.reservation) {
        details.textContent = "Future reservation";
    } else {
        details.textContent = "Ready for booking";
    }

    card.append(number, vehicleIcon, status, details);

    if (slot.reservation) {
        const reservationInfo = document.createElement("div");
        reservationInfo.className = "slot-reservation-info";

        const title = document.createElement("strong");
        title.textContent = slot.occupied
            ? "Reservation schedule"
            : "Upcoming booking";

        const vehicle = document.createElement("div");
        vehicle.textContent = `Vehicle: ${slot.reservation.vehicle_number}`;

        const date = document.createElement("div");
        date.textContent =
            `Date: ${formatReservationDate(slot.reservation.reservation_date)}`;

        const time = document.createElement("div");
        time.textContent =
            `${formatReservationTime(slot.reservation.entry_time)} – ${formatReservationTime(slot.reservation.exit_time)}`;

        reservationInfo.append(title, vehicle, date, time);
        card.appendChild(reservationInfo);
    }

    return card;
}

function renderSlots(slots, container) {
    if (!container) return;

    container.replaceChildren();

    slots.forEach(slot => {
        container.appendChild(createSlotCard(slot));
    });
}

async function updateDashboard() {
    try {
        const response = await fetch("/api/slots", {
            cache: "no-store"
        });

        if (!response.ok) {
            throw new Error("Unable to load parking slots.");
        }

        const slots = await response.json();

        const occupied = slots.filter(slot => slot.occupied).length;
        const available = slots.length - occupied;

        renderSlots(slots, document.getElementById("parkingPreviewGrid"));
        renderSlots(slots, document.getElementById("parkingGrid"));

        const ids = {
            totalSlots: slots.length,
            availableSlots: available,
            occupiedSlots: occupied,
            parkingTotal: slots.length,
            parkingAvailable: available,
            parkingOccupied: occupied
        };

        Object.entries(ids).forEach(([id, value]) => {
            const element = document.getElementById(id);
            if (element) element.textContent = value;
        });

    } catch (error) {
        console.error(error);

        const preview = document.getElementById("parkingPreviewGrid");
        const grid = document.getElementById("parkingGrid");

        if (preview) preview.textContent = "Could not load parking slots.";
        if (grid) grid.textContent = "Could not load parking slots.";
    }
}


// QUICK BOOKING

if (bookingForm) {
    bookingForm.addEventListener("submit", async event => {
        event.preventDefault();
        clearMessage();

        const vehicle = vehicleInput.value.trim().toUpperCase();

        if (!vehicle) {
            showMessage("Please enter a vehicle number.", "error");
            return;
        }

        bookButton.disabled = true;
        bookButton.textContent = "Processing...";

        try {
            const response = await fetch("/api/book", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ vehicle })
            });

            const result = await response.json();

            showMessage(
                result.message || "Booking request completed.",
                response.ok ? "success" : "error"
            );

            if (response.ok) {
                vehicleInput.value = "";

                await Promise.all([
                    updateDashboard(),
                    loadParkingHistory(),
                    loadAnalytics()
                ]);
            }

        } catch (error) {
            console.error(error);
            showMessage("Unable to connect to the server.", "error");

        } finally {
            bookButton.disabled = false;
            bookButton.innerHTML = "<span>＋</span> Book an Immediate Slot";
        }
    });
}


// CANCEL IMMEDIATE BOOKING

if (cancelButton) {
    cancelButton.addEventListener("click", async () => {
        clearMessage();

        const vehicle = vehicleInput.value.trim().toUpperCase();

        if (!vehicle) {
            showMessage(
                "Enter the vehicle number to cancel its booking.",
                "error"
            );
            vehicleInput.focus();
            return;
        }

        cancelButton.disabled = true;
        cancelButton.textContent = "Cancelling...";

        try {
            const response = await fetch("/api/cancel", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ vehicle })
            });

            const result = await response.json();

            showMessage(
                result.message || "Cancellation request completed.",
                response.ok ? "success" : "error"
            );

            if (response.ok) {
                vehicleInput.value = "";

                await Promise.all([
                    updateDashboard(),
                    loadParkingHistory(),
                    loadAnalytics()
                ]);
            }

        } catch (error) {
            console.error(error);
            showMessage("Unable to connect to the server.", "error");

        } finally {
            cancelButton.disabled = false;
            cancelButton.textContent = "Cancel Existing Booking";
        }
    });
}


// PARKING HISTORY

async function loadParkingHistory() {
    const table = document.getElementById("historyTable");
    if (!table) return;

    try {
        const response = await fetch("/api/history", {
            cache: "no-store"
        });

        if (!response.ok) {
            throw new Error("Unable to load history.");
        }

        const history = await response.json();
        table.replaceChildren();

        if (history.length === 0) {
            const row = document.createElement("tr");
            const cell = document.createElement("td");

            cell.colSpan = 5;
            cell.className = "loading-text";
            cell.textContent = "No parking history available yet.";

            row.appendChild(cell);
            table.appendChild(row);
            return;
        }

        history.forEach(record => {
            const row = document.createElement("tr");

            const values = [
                record.vehicle_number,
                `P${record.slot_number}`,
                formatDate(record.booking_time),
                formatDate(record.exit_time)
            ];

            values.forEach(value => {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.appendChild(cell);
            });

            const statusCell = document.createElement("td");
            const badge = document.createElement("span");

            badge.className = "status-badge";
            badge.textContent = record.status;

            statusCell.appendChild(badge);
            row.appendChild(statusCell);
            table.appendChild(row);
        });

    } catch (error) {
        console.error(error);
        table.innerHTML =
            '<tr><td colspan="5" class="loading-text">Could not load parking history.</td></tr>';
    }
}


// RESET RESERVATION SELECTION

function resetReservationSelection() {
    availabilityRequestNumber++;

    selectedReservationSlot = null;
    availableReservationSlots = [];

    if (confirmReservationButton) {
        confirmReservationButton.disabled = true;
    }

    if (reservationSlots) {
        reservationSlots.replaceChildren();

        const text = document.createElement("p");
        text.className = "loading-text";
        text.textContent = "Check availability to see parking slots.";

        reservationSlots.appendChild(text);
    }
}


// CHECK RESERVATION AVAILABILITY

if (checkAvailabilityButton) {
    checkAvailabilityButton.addEventListener("click", async () => {
        clearReservationMessage();
        resetReservationSelection();

        const requestNumber = availabilityRequestNumber;

        const vehicle = reservationVehicle.value.trim().toUpperCase();
        const date = reservationDate.value;
        const entry_time = entryTime.value;
        const exit_time = exitTime.value;

        if (!vehicle || !date || !entry_time || !exit_time) {
            showReservationMessage(
                "Please fill in all reservation details.",
                "error"
            );
            return;
        }

        if (entry_time >= exit_time) {
            showReservationMessage(
                "Exit time must be later than entry time.",
                "error"
            );
            return;
        }

        checkAvailabilityButton.disabled = true;
        checkAvailabilityButton.textContent = "Checking...";

        try {
            const response = await fetch("/api/reservations/availability", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ date, entry_time, exit_time })
            });

            const result = await response.json();

            if (!response.ok) {
                throw new Error(result.message || "Could not check availability.");
            }

            if (requestNumber !== availabilityRequestNumber) return;

            availableReservationSlots = result.available_slots || [];

            if (availableReservationSlots.length === 0) {
                showReservationMessage(
                    result.message || "No slots are available for this time.",
                    "error"
                );
                return;
            }

            showReservationMessage(
                result.message || "Available slots found. Select a slot below.",
                "success"
            );

            renderAvailableReservationSlots();

        } catch (error) {
            console.error(error);

            if (requestNumber === availabilityRequestNumber) {
                showReservationMessage(error.message, "error");
            }

        } finally {
            if (requestNumber === availabilityRequestNumber) {
                checkAvailabilityButton.disabled = false;
                checkAvailabilityButton.textContent = "Check Available Slots →";
            }
        }
    });
}


// DISPLAY AVAILABLE RESERVATION SLOTS

function renderAvailableReservationSlots() {
    if (!reservationSlots) return;

    reservationSlots.replaceChildren();

    availableReservationSlots.forEach(slotNumber => {
        const button = document.createElement("button");

        button.type = "button";
        button.className = "reservation-slot";
        button.textContent = `P${slotNumber}`;

        button.addEventListener("click", () => {
            selectedReservationSlot = slotNumber;

            document.querySelectorAll(".reservation-slot").forEach(slot => {
                slot.classList.remove("selected");
            });

            button.classList.add("selected");

            if (confirmReservationButton) {
                confirmReservationButton.disabled = false;
            }

            showReservationMessage(
                `Parking slot P${slotNumber} selected.`,
                "success"
            );
        });

        reservationSlots.appendChild(button);
    });
}


// CONFIRM RESERVATION

if (confirmReservationButton) {
    confirmReservationButton.addEventListener("click", async () => {
        clearReservationMessage();

        const vehicle = reservationVehicle.value.trim().toUpperCase();
        const date = reservationDate.value;
        const entry_time = entryTime.value;
        const exit_time = exitTime.value;

        if (!vehicle || !date || !entry_time || !exit_time) {
            showReservationMessage(
                "Please complete all reservation details.",
                "error"
            );
            return;
        }

        if (selectedReservationSlot === null) {
            showReservationMessage(
                "Please select an available parking slot.",
                "error"
            );
            return;
        }

        const slotNumber = selectedReservationSlot;

        confirmReservationButton.disabled = true;
        confirmReservationButton.textContent = "Confirming...";

        try {
            const response = await fetch("/api/reservations/book", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    vehicle,
                    date,
                    entry_time,
                    exit_time,
                    slot_number: slotNumber
                })
            });

            const result = await response.json();

            if (!response.ok) {
                throw new Error(result.message || "Reservation could not be completed.");
            }

            showReservationMessage(
                result.message || "Reservation confirmed successfully!",
                "success"
            );

            reservationVehicle.value = "";
            reservationDate.value = "";
            entryTime.value = "";
            exitTime.value = "";

            resetReservationSelection();

            await Promise.all([
                loadReservations(),
                updateDashboard(),
                loadAnalytics()
            ]);

        } catch (error) {
            console.error(error);
            showReservationMessage(error.message, "error");
            resetReservationSelection();

        } finally {
            confirmReservationButton.textContent = "Confirm Reservation";
        }
    });
}


// LOAD RESERVATIONS TABLE

async function loadReservations() {
    if (!reservationsTable) return;

    try {
        const response = await fetch("/api/reservations", {
            cache: "no-store"
        });

        if (!response.ok) {
            throw new Error("Unable to load reservations.");
        }

        const reservations = await response.json();

        reservationsTable.replaceChildren();

        if (reservations.length === 0) {
            const row = document.createElement("tr");
            const cell = document.createElement("td");

            cell.colSpan = 7;
            cell.className = "loading-text";
            cell.textContent = "No reservations available yet.";

            row.appendChild(cell);
            reservationsTable.appendChild(row);
            return;
        }

        reservations.forEach(record => {
            const row = document.createElement("tr");

            const values = [
                record.vehicle_number,
                `P${record.slot_number}`,
                formatReservationDate(record.reservation_date),
                formatReservationTime(record.entry_time),
                formatReservationTime(record.exit_time)
            ];

            values.forEach(value => {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.appendChild(cell);
            });

            const statusCell = document.createElement("td");
            const badge = document.createElement("span");

            badge.className = "status-badge";
            badge.textContent = record.status;

            statusCell.appendChild(badge);
            row.appendChild(statusCell);

            const actionCell = document.createElement("td");

            if (String(record.status).toLowerCase() === "confirmed") {
                const cancelReservationButton = document.createElement("button");

                cancelReservationButton.type = "button";
                cancelReservationButton.className = "cancel-button";
                cancelReservationButton.textContent = "Cancel";

                cancelReservationButton.addEventListener("click", () => {
                    cancelReservation(record.id, cancelReservationButton);
                });

                actionCell.appendChild(cancelReservationButton);
            } else {
                actionCell.textContent = "—";
            }

            row.appendChild(actionCell);
            reservationsTable.appendChild(row);
        });

    } catch (error) {
        console.error(error);
        reservationsTable.innerHTML =
            '<tr><td colspan="7" class="loading-text">Could not load reservations.</td></tr>';
    }
}


// CANCEL RESERVATION

async function cancelReservation(reservationId, button) {
    const confirmed = window.confirm(
        "Are you sure you want to cancel this reservation?"
    );

    if (!confirmed) return;

    button.disabled = true;
    button.textContent = "Cancelling...";

    try {
        const response = await fetch("/api/reservations/cancel", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ reservation_id: reservationId })
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.message || "Could not cancel reservation.");
        }

        await Promise.all([
            loadReservations(),
            updateDashboard(),
            loadAnalytics()
        ]);

        resetReservationSelection();

        showReservationMessage(
            "Reservation cancelled successfully! Check availability again to see the released slot.",
            "success"
        );

    } catch (error) {
        console.error(error);
        showReservationMessage(error.message, "error");

        button.disabled = false;
        button.textContent = "Cancel";
    }
}


// ANALYTICS

async function loadAnalytics() {
    try {
        const response = await fetch("/api/analytics", {
            cache: "no-store"
        });

        if (!response.ok) {
            throw new Error("Unable to load analytics.");
        }

        const data = await response.json();

        const values = {
            analyticsTotal: data.total_slots ?? TOTAL_SLOTS,
            analyticsOccupied: data.occupied_slots ?? 0,
            analyticsAvailable: data.available_slots ?? TOTAL_SLOTS,
            analyticsCancelled: data.cancelled_bookings ?? 0
        };

        Object.entries(values).forEach(([id, value]) => {
            const element = document.getElementById(id);
            if (element) element.textContent = value;
        });

        renderHourlyChart(data.hourly_bookings || []);

    } catch (error) {
        console.error(error);

        const chart = document.getElementById("hourlyChart");
        if (chart) chart.textContent = "Could not load analytics.";
    }
}


// HOURLY CHART

function renderHourlyChart(hourlyData) {
    const chart = document.getElementById("hourlyChart");
    if (!chart) return;

    chart.replaceChildren();

    if (!hourlyData.length) {
        const empty = document.createElement("p");
        empty.className = "loading-text";
        empty.textContent = "No booking activity recorded yet.";
        chart.appendChild(empty);
        return;
    }

    const maximum = Math.max(
        ...hourlyData.map(item => Number(item.total) || 0),
        1
    );

    hourlyData.forEach(item => {
        const value = Number(item.total) || 0;
        const hour = Number(item.hour);

        const column = document.createElement("div");
        column.className = "chart-column";

        const valueLabel = document.createElement("span");
        valueLabel.className = "chart-value";
        valueLabel.textContent = value;

        const barWrap = document.createElement("div");
        barWrap.className = "chart-bar-wrap";

        const bar = document.createElement("div");
        bar.className = "chart-bar";
        bar.style.height = `${Math.max((value / maximum) * 100, 2)}%`;
        bar.title = `${value} booking(s)`;

        barWrap.appendChild(bar);

        const hourLabel = document.createElement("span");
        hourLabel.className = "chart-hour";
        hourLabel.textContent = `${String(hour).padStart(2, "0")}:00`;

        column.append(valueLabel, barWrap, hourLabel);
        chart.appendChild(column);
    });
}


// MACHINE LEARNING PREDICTION

function formatHour(hour) {
    return `${String(Number(hour)).padStart(2, "0")}:00`;
}

function renderPredictionChart(hourlyPredictions) {
    const chart = document.getElementById("predictionChart");
    if (!chart) return;

    chart.replaceChildren();

    const entries = Object.entries(hourlyPredictions || {})
        .sort((a, b) => Number(a[0]) - Number(b[0]));

    if (!entries.length) {
        chart.textContent = "No prediction data available.";
        return;
    }

    const maximum = Math.max(
        ...entries.map(([, value]) => Number(value) || 0),
        1
    );

    entries.forEach(([hour, demand]) => {
        const value = Number(demand) || 0;

        const column = document.createElement("div");
        column.className = "chart-column prediction-column";

        const valueLabel = document.createElement("span");
        valueLabel.className = "chart-value";
        valueLabel.textContent = value;

        const barWrap = document.createElement("div");
        barWrap.className = "chart-bar-wrap";

        const bar = document.createElement("div");
        bar.className = "chart-bar prediction-bar";
        bar.style.height = `${Math.max((value / maximum) * 100, 2)}%`;
        bar.title = `${value} predicted bookings at ${formatHour(hour)}`;

        barWrap.appendChild(bar);

        const hourLabel = document.createElement("span");
        hourLabel.className = "chart-hour";
        hourLabel.textContent = formatHour(hour);

        column.append(valueLabel, barWrap, hourLabel);
        chart.appendChild(column);
    });
}


// UPDATE SMART INSIGHT ELEMENTS

function updateInsightElement(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
}


// UPDATE DEMAND LEVEL IN BOTH PLACES

function updateDemandLevel(value) {
    const ids = ["demandLevel", "analyticsDemandLevel"];

    ids.forEach(id => {
        const element = document.getElementById(id);

        if (!element) return;

        element.textContent = value;

        element.classList.remove(
            "demand-low",
            "demand-medium",
            "demand-high"
        );

        const level = String(value).toLowerCase();

        if (["low", "medium", "high"].includes(level)) {
            element.classList.add(`demand-${level}`);
        }
    });
}


// LOAD MACHINE LEARNING PREDICTION

async function loadPrediction() {
    try {
        const response = await fetch("/api/prediction", {
            cache: "no-store"
        });

        if (!response.ok) {
            throw new Error("Prediction unavailable.");
        }

        const data = await response.json();

        if (!data.success) {
            updateInsightElement("predictedDemand", "--");
            updateInsightElement("peakHour", "--");
            updateInsightElement("peakDemand", "--");

            updateDemandLevel("Insufficient data");

            updateInsightElement("quietestHour", "--");

            updateInsightElement(
                "smartRecommendation",
                data.message || "Not enough booking data."
            );

            renderPredictionChart({});
            return;
        }

        // Existing prediction values
        updateInsightElement("predictedDemand", data.peak_demand);
        updateInsightElement("peakHour", data.peak_hour_formatted);
        updateInsightElement("peakDemand", data.peak_demand);

        // Demand level in Dashboard AND Analytics
        updateDemandLevel(data.demand_level);

        // Additional ML insights
        updateInsightElement(
            "quietestHour",
            data.quietest_hour_formatted
        );

        updateInsightElement(
            "smartRecommendation",
            data.recommendation
        );

        // Prediction chart
        renderPredictionChart(data.predicted_demand);

    } catch (error) {
        console.error(error);

        updateInsightElement("predictedDemand", "--");
        updateInsightElement("peakHour", "--");
        updateInsightElement("peakDemand", "--");

        updateDemandLevel("Unavailable");

        updateInsightElement("quietestHour", "--");

        updateInsightElement(
            "smartRecommendation",
            "Could not load predictions. Please try again."
        );
    }
}


// MINIMUM RESERVATION DATE

function setMinimumReservationDate() {
    if (!reservationDate) return;

    const today = new Date();

    const localDate = [
        today.getFullYear(),
        String(today.getMonth() + 1).padStart(2, "0"),
        String(today.getDate()).padStart(2, "0")
    ].join("-");

    reservationDate.min = localDate;
}

setMinimumReservationDate();


// RESET AVAILABILITY WHEN DETAILS CHANGE

[
    reservationVehicle,
    reservationDate,
    entryTime,
    exitTime
].filter(Boolean).forEach(input => {
    input.addEventListener("input", () => {
        resetReservationSelection();
        clearReservationMessage();
    });
});


// RESERVATION FORM SUBMIT

const reservationForm = document.getElementById("reservationForm");

if (reservationForm) {
    reservationForm.addEventListener("submit", event => {
        event.preventDefault();

        if (checkAvailabilityButton) {
            checkAvailabilityButton.click();
        }
    });
}


// INITIAL LOAD

async function initializeApp() {
    showView("dashboard");

    await Promise.all([
        updateDashboard(),
        loadPrediction(),
        loadParkingHistory(),
        loadAnalytics(),
        loadReservations()
    ]);
}

initializeApp();


// AUTOMATIC REFRESH

setInterval(updateDashboard, 15000);
setInterval(loadPrediction, 30000);


// CAMERA SCAN (AI VISION)
const scanPhoto = document.getElementById("scanPhoto");
const scanPhase = document.getElementById("scanPhase");
const scanButton = document.getElementById("scanButton");
const scanResult = document.getElementById("scanResult");

function showScanResult(text, type) {
    if (!scanResult) return;
    scanResult.textContent = text;
    scanResult.className = type ? `message ${type}` : "message";
}

if (scanButton) {
    scanButton.addEventListener("click", () => {
        const file = scanPhoto && scanPhoto.files[0];

        if (!file) {
            showScanResult("Choose a camera photo first.", "error");
            return;
        }

        const reader = new FileReader();

        reader.onload = () => {
            scanButton.disabled = true;
            showScanResult("Scanning vehicle…", "");

            fetch("/api/scan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    image: reader.result,
                    phase: scanPhase ? scanPhase.value : "entry"
                })
            })
                .then(response =>
                    response.json().then(body => ({
                        status: response.status,
                        body
                    }))
                )
                .then(({ status, body }) => {
                    showScanResult(
                        body.message || "Done.",
                        status < 400 ? "success" : "error"
                    );

                    if (status < 400) {
                        if (typeof updateDashboard === "function") updateDashboard();
                        if (scanPhoto) scanPhoto.value = "";
                    }
                })
                .catch(() => showScanResult("Scan request failed.", "error"))
                .finally(() => {
                    scanButton.disabled = false;
                });
        };

        reader.readAsDataURL(file);
    });
}
