// Calendar files (.ics) and "add to Google Calendar" links for customers.

function icsDate(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function icsText(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function fold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) {
    out.push(rest.slice(0, 74));
    rest = ' ' + rest.slice(74);
  }
  out.push(rest);
  return out.join('\r\n');
}

export function bookingIcs({ booking, typeName, formatName, location, manageUrl, cancelled = false }) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//The Safe Place//Booking//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${cancelled ? 'CANCEL' : 'PUBLISH'}`,
    'BEGIN:VEVENT',
    `UID:${booking.reference}@thesafeplace.eu`,
    `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(booking.start_at)}`,
    `DTEND:${icsDate(booking.end_at)}`,
    `SEQUENCE:${Math.floor(new Date(booking.updated_at).getTime() / 1000) % 100000}`,
    `SUMMARY:${icsText(`The Safe Place · ${typeName}`)}`,
    `DESCRIPTION:${icsText(`${formatName}\nBooking reference: ${booking.reference}\nManage your booking: ${manageUrl}`)}`,
    `LOCATION:${icsText(location || formatName)}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

export function googleCalendarLink({ booking, typeName, formatName, location, manageUrl }) {
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: `The Safe Place · ${typeName}`,
    dates: `${icsDate(booking.start_at)}/${icsDate(booking.end_at)}`,
    details: `${formatName}\nBooking reference: ${booking.reference}\nManage your booking: ${manageUrl}`,
    location: location || formatName,
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}
