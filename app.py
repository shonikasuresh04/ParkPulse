
from flask import Flask, abort, render_template, request, jsonify
import sqlite3
import os
from datetime import datetime, date
from ml_model.parking_prediction import predict_parking_demand

app = Flask(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATABASE = os.path.join(BASE_DIR, 'database', 'parking.db')

TOTAL_SLOTS = 12

# Server-rendered views. Each one is a real URL so deep links, refresh and
# the browser's back button all behave; the client router enhances from here.
VIEW_TITLES = {
    'dashboard': 'Overview',
    'parking': 'Lot monitor',
    'analytics': 'Analytics',
    'history': 'History',
}


def get_db_connection():
    conn = sqlite3.connect(DATABASE, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def create_tables():
    os.makedirs(os.path.dirname(DATABASE), exist_ok=True)
    conn = get_db_connection()

    conn.execute('''
        CREATE TABLE IF NOT EXISTS bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL UNIQUE,
            slot_number INTEGER NOT NULL UNIQUE,
            booking_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')

    conn.execute('''
        CREATE TABLE IF NOT EXISTS parking_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL,
            slot_number INTEGER NOT NULL,
            booking_time TIMESTAMP,
            exit_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            status TEXT NOT NULL
        )
    ''')

    conn.execute('''
        CREATE TABLE IF NOT EXISTS reservations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL,
            slot_number INTEGER NOT NULL,
            reservation_date TEXT NOT NULL,
            entry_time TEXT NOT NULL,
            exit_time TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Confirmed',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')

    conn.execute('''
        CREATE INDEX IF NOT EXISTS idx_reservation_slot_time
        ON reservations(reservation_date, slot_number, entry_time, exit_time)
    ''')

    conn.commit()
    conn.close()


def valid_reservation_date(value):
    try:
        selected = date.fromisoformat(value)
        return selected >= date.today()
    except (ValueError, TypeError):
        return False


def valid_time(value):
    try:
        datetime.strptime(value, "%H:%M")
        return True
    except (ValueError, TypeError):
        return False


def get_current_occupancy():
    today = date.today().isoformat()
    now = datetime.now().strftime("%H:%M")

    conn = get_db_connection()

    quick_bookings = conn.execute('''
        SELECT slot_number, vehicle_number
        FROM bookings
    ''').fetchall()

    active_reservations = conn.execute('''
        SELECT slot_number, vehicle_number
        FROM reservations
        WHERE reservation_date = ?
          AND status = 'Confirmed'
          AND entry_time <= ?
          AND exit_time > ?
    ''', (today, now, now)).fetchall()

    conn.close()

    occupied = {}

    for booking in quick_bookings:
        occupied[booking['slot_number']] = {
            'vehicle': booking['vehicle_number'],
            'source': 'Immediate Booking'
        }

    for reservation in active_reservations:
        slot = reservation['slot_number']

        if slot not in occupied:
            occupied[slot] = {
                'vehicle': reservation['vehicle_number'],
                'source': 'Active Reservation'
            }

    return occupied


def get_next_reservations():
    today = date.today().isoformat()
    now = datetime.now().strftime("%H:%M")

    conn = get_db_connection()

    rows = conn.execute('''
        SELECT *
        FROM reservations
        WHERE status = 'Confirmed'
          AND (
              reservation_date > ?
              OR (
                  reservation_date = ?
                  AND exit_time > ?
              )
          )
        ORDER BY reservation_date ASC, entry_time ASC
    ''', (today, today, now)).fetchall()

    conn.close()

    next_reservations = {}

    for row in rows:
        slot = row['slot_number']

        if slot not in next_reservations:
            next_reservations[slot] = dict(row)

    return next_reservations


@app.route('/')
def home():
    return render_template(
        'index.html',
        view='dashboard',
        title=VIEW_TITLES['dashboard'],
    )


@app.route('/<view_name>')
def view_page(view_name):
    if view_name not in VIEW_TITLES:
        abort(404)

    return render_template(
        'index.html',
        view=view_name,
        title=VIEW_TITLES[view_name],
    )


@app.route('/api/slots', methods=['GET'])
def get_slots():
    occupied = get_current_occupancy()
    next_reservations = get_next_reservations()

    slots = []

    for i in range(1, TOTAL_SLOTS + 1):
        current = occupied.get(i)
        reservation = next_reservations.get(i)

        slots.append({
            'id': i,
            'occupied': current is not None,
            'vehicle': current['vehicle'] if current else '',
            'source': current['source'] if current else '',
            'reservation': reservation,
            'reserved': reservation is not None
        })

    return jsonify(slots)


@app.route('/api/book', methods=['POST'])
def book_slot():
    data = request.get_json(silent=True) or {}
    vehicle = data.get('vehicle', '').strip().upper()

    if not vehicle:
        return jsonify({'message': 'Enter a vehicle number.'}), 400

    conn = get_db_connection()

    try:
        conn.execute("BEGIN IMMEDIATE")

        existing = conn.execute(
            'SELECT id FROM bookings WHERE vehicle_number = ?',
            (vehicle,)
        ).fetchone()

        if existing:
            conn.rollback()
            return jsonify({
                'message': 'This vehicle already has a booking.'
            }), 400

        now = datetime.now().strftime("%H:%M")
        today = date.today().isoformat()

        active = conn.execute('''
            SELECT DISTINCT slot_number
            FROM reservations
            WHERE reservation_date = ?
              AND status = 'Confirmed'
              AND entry_time <= ?
              AND exit_time > ?
        ''', (today, now, now)).fetchall()

        reserved_now = {row['slot_number'] for row in active}

        quick = conn.execute(
            'SELECT slot_number FROM bookings'
        ).fetchall()

        occupied_slots = (
            {row['slot_number'] for row in quick}
            | reserved_now
        )

        available_slot = next(
            (
                i for i in range(1, TOTAL_SLOTS + 1)
                if i not in occupied_slots
            ),
            None
        )

        if available_slot is None:
            conn.rollback()
            return jsonify({'message': 'Parking is full.'}), 400

        conn.execute('''
            INSERT INTO bookings (vehicle_number, slot_number)
            VALUES (?, ?)
        ''', (vehicle, available_slot))

        conn.commit()

        return jsonify({
            'message': f'Booking successful! Your slot is {available_slot}.'
        })

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Immediate booking failed")
        return jsonify({
            'message': 'Could not complete booking. Please try again.'
        }), 500

    finally:
        conn.close()


@app.route('/api/cancel', methods=['POST'])
def cancel_booking():
    data = request.get_json(silent=True) or {}
    vehicle = data.get('vehicle', '').strip().upper()

    if not vehicle:
        return jsonify({'message': 'Enter a vehicle number.'}), 400

    conn = get_db_connection()

    try:
        conn.execute("BEGIN IMMEDIATE")

        booking = conn.execute('''
            SELECT *
            FROM bookings
            WHERE vehicle_number = ?
        ''', (vehicle,)).fetchone()

        if booking is None:
            conn.rollback()
            return jsonify({
                'message': 'No booking found for this vehicle.'
            }), 404

        conn.execute('''
            INSERT INTO parking_history
            (vehicle_number, slot_number, booking_time, status)
            VALUES (?, ?, ?, ?)
        ''', (
            booking['vehicle_number'],
            booking['slot_number'],
            booking['booking_time'],
            'Cancelled'
        ))

        conn.execute(
            'DELETE FROM bookings WHERE vehicle_number = ?',
            (vehicle,)
        )

        conn.commit()

        return jsonify({
            'message': f'Booking cancelled for {vehicle}.'
        })

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Immediate cancellation failed")
        return jsonify({
            'message': 'Could not cancel booking.'
        }), 500

    finally:
        conn.close()


@app.route('/api/reservations/availability', methods=['POST'])
def check_reservation_availability():
    data = request.get_json(silent=True) or {}

    reservation_date = data.get('date', '')
    entry_time = data.get('entry_time', '')
    exit_time = data.get('exit_time', '')

    if not valid_reservation_date(reservation_date):
        return jsonify({'message': 'Select a valid reservation date.'}), 400

    if not valid_time(entry_time) or not valid_time(exit_time):
        return jsonify({'message': 'Enter valid entry and exit times.'}), 400

    if entry_time >= exit_time:
        return jsonify({
            'message': 'Exit time must be later than entry time.'
        }), 400

    if reservation_date == date.today().isoformat():
        if entry_time < datetime.now().strftime("%H:%M"):
            return jsonify({
                'message': 'Entry time cannot be in the past.'
            }), 400

    conn = get_db_connection()

    try:
        reserved = conn.execute('''
            SELECT slot_number
            FROM reservations
            WHERE reservation_date = ?
              AND status = 'Confirmed'
              AND entry_time < ?
              AND exit_time > ?
        ''', (reservation_date, exit_time, entry_time)).fetchall()

        reserved_slots = {row['slot_number'] for row in reserved}

        if reservation_date == date.today().isoformat():
            quick_bookings = conn.execute('''
                SELECT slot_number FROM bookings
            ''').fetchall()

            reserved_slots.update(
                row['slot_number'] for row in quick_bookings
            )

        available_slots = [
            i for i in range(1, TOTAL_SLOTS + 1)
            if i not in reserved_slots
        ]

        return jsonify({
            'available_slots': available_slots,
            'message': (
                'Available slots found.'
                if available_slots
                else 'No slots available for this time period.'
            )
        })

    finally:
        conn.close()


@app.route('/api/reservations/book', methods=['POST'])
def create_reservation():
    data = request.get_json(silent=True) or {}

    vehicle = data.get('vehicle', '').strip().upper()
    reservation_date = data.get('date', '')
    entry_time = data.get('entry_time', '')
    exit_time = data.get('exit_time', '')
    slot_number = data.get('slot_number')

    if not vehicle:
        return jsonify({'message': 'Enter a vehicle number.'}), 400

    if not valid_reservation_date(reservation_date):
        return jsonify({'message': 'Select a valid reservation date.'}), 400

    if not valid_time(entry_time) or not valid_time(exit_time):
        return jsonify({'message': 'Enter valid entry and exit times.'}), 400

    if entry_time >= exit_time:
        return jsonify({
            'message': 'Exit time must be later than entry time.'
        }), 400

    if reservation_date == date.today().isoformat():
        if entry_time < datetime.now().strftime("%H:%M"):
            return jsonify({
                'message': 'Entry time cannot be in the past.'
            }), 400

    try:
        slot_number = int(slot_number)
    except (ValueError, TypeError):
        return jsonify({'message': 'Select a valid parking slot.'}), 400

    if not 1 <= slot_number <= TOTAL_SLOTS:
        return jsonify({'message': 'Invalid parking slot.'}), 400

    conn = get_db_connection()

    try:
        conn.execute("BEGIN IMMEDIATE")

        conflict = conn.execute('''
            SELECT id
            FROM reservations
            WHERE reservation_date = ?
              AND slot_number = ?
              AND status = 'Confirmed'
              AND entry_time < ?
              AND exit_time > ?
        ''', (reservation_date, slot_number, exit_time, entry_time)).fetchone()

        if conflict:
            conn.rollback()
            return jsonify({
                'message': 'This slot is already reserved during that time.'
            }), 409

        if reservation_date == date.today().isoformat():
            quick_conflict = conn.execute('''
                SELECT id
                FROM bookings
                WHERE slot_number = ?
            ''', (slot_number,)).fetchone()

            if quick_conflict:
                conn.rollback()
                return jsonify({
                    'message': 'This slot is currently occupied by an immediate booking.'
                }), 409

        conn.execute('''
            INSERT INTO reservations
            (
                vehicle_number,
                slot_number,
                reservation_date,
                entry_time,
                exit_time,
                status
            )
            VALUES (?, ?, ?, ?, ?, 'Confirmed')
        ''', (
            vehicle,
            slot_number,
            reservation_date,
            entry_time,
            exit_time
        ))

        conn.commit()

        return jsonify({
            'message': f'Reservation confirmed! Your slot is P{slot_number}.',
            'slot_number': slot_number
        })

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Reservation failed")
        return jsonify({
            'message': 'Could not complete reservation. Please try again.'
        }), 500

    finally:
        conn.close()


@app.route('/api/reservations', methods=['GET'])
def get_reservations():
    conn = get_db_connection()

    reservations = conn.execute('''
        SELECT *
        FROM reservations
        ORDER BY reservation_date DESC, entry_time DESC
    ''').fetchall()

    conn.close()

    return jsonify([dict(row) for row in reservations])


@app.route('/api/reservations/cancel', methods=['POST'])
def cancel_reservation():
    data = request.get_json(silent=True) or {}

    try:
        reservation_id = int(data.get('reservation_id'))
    except (ValueError, TypeError):
        return jsonify({'message': 'Invalid reservation ID.'}), 400

    conn = get_db_connection()

    try:
        conn.execute("BEGIN IMMEDIATE")

        reservation = conn.execute('''
            SELECT *
            FROM reservations
            WHERE id = ? AND status = 'Confirmed'
        ''', (reservation_id,)).fetchone()

        if reservation is None:
            conn.rollback()
            return jsonify({
                'message': 'Reservation not found or already cancelled.'
            }), 404

        conn.execute('''
            UPDATE reservations
            SET status = 'Cancelled'
            WHERE id = ?
        ''', (reservation_id,))

        conn.commit()

        return jsonify({
            'message': 'Reservation cancelled successfully.'
        })

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Reservation cancellation failed")
        return jsonify({
            'message': 'Could not cancel reservation.'
        }), 500

    finally:
        conn.close()


@app.route('/api/history', methods=['GET'])
def get_history():
    conn = get_db_connection()

    history = conn.execute('''
        SELECT *
        FROM parking_history
        ORDER BY id DESC
    ''').fetchall()

    conn.close()

    return jsonify([dict(row) for row in history])


@app.route('/api/analytics', methods=['GET'])
def get_analytics():
    conn = get_db_connection()

    occupied = conn.execute(
        'SELECT COUNT(*) FROM bookings'
    ).fetchone()[0]

    total_bookings = conn.execute('''
        SELECT
            (SELECT COUNT(*) FROM bookings) +
            (SELECT COUNT(*) FROM parking_history)
    ''').fetchone()[0]

    cancelled_bookings = conn.execute('''
        SELECT COUNT(*)
        FROM parking_history
        WHERE status = 'Cancelled'
    ''').fetchone()[0]

    hourly_data = conn.execute('''
        SELECT
            strftime('%H', booking_time) AS hour,
            COUNT(*) AS total
        FROM parking_history
        GROUP BY hour
        ORDER BY hour
    ''').fetchall()

    conn.close()

    current_occupied = len(get_current_occupancy())

    return jsonify({
        'total_slots': TOTAL_SLOTS,
        'occupied_slots': current_occupied,
        'available_slots': TOTAL_SLOTS - current_occupied,
        'total_completed_records': total_bookings,
        'cancelled_bookings': cancelled_bookings,
        'hourly_bookings': [dict(row) for row in hourly_data]
    })


# MACHINE LEARNING PREDICTION

@app.route('/api/prediction', methods=['GET'])
def get_prediction():
    prediction = predict_parking_demand()

    if not isinstance(prediction, dict):
        return jsonify({
            'success': False,
            'message': prediction
        }), 200

    return jsonify({
        'success': True,

        'predicted_demand': prediction['hourly_predictions'],

        'peak_hour': prediction['peak_hour'],
        'peak_demand': prediction['peak_demand'],
        'peak_hour_formatted': prediction['peak_hour_formatted'],

        'demand_level': prediction['demand_level'],
        'quietest_hour': prediction['quietest_hour'],
        'quietest_hour_formatted': prediction['quietest_hour_formatted'],
        'recommendation': prediction['recommendation']
    })


create_tables()


if __name__ == '__main__':
    app.run(debug=True)
