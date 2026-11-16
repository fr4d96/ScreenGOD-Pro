/* ScreenGOD site. No network requests, no dependencies. */
(function () {
  'use strict';

  /* OWNER: replace this placeholder with the real contact address before publishing.
     It is the only place the address is set; the "Request a live demo" button is built from it. */
  var CONTACT_EMAIL = 'hello@example.com';

  var SUBJECT = 'ScreenGOD live demo request';
  var BODY = 'Hello,\n\nI would like a live demo of ScreenGOD.\n\nVenue size (number of rooms):\n';

  var link = document.getElementById('contact-link');
  if (link) {
    link.setAttribute('href', 'mailto:' + CONTACT_EMAIL + '?subject=' + encodeURIComponent(SUBJECT) + '&body=' + encodeURIComponent(BODY));
  }
}());
