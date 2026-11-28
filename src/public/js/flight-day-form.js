document.addEventListener('DOMContentLoaded', function () {
  // Lentopaikka: näytä valitun kentän kiinteät ajoneuvot ja satunnaiset ajoneuvot.
  // Piilotetut kentät poistetaan käytöstä, jotta niitä ei lähetetä. Ajoneuvo, jolle on jo
  // kirjattu hinauksia, pysyy näkyvissä.
  var airfieldInput = document.getElementById('airfield_id');
  var vehicleRows = document.querySelectorAll('.vehicle-row[data-airfield]');
  var noVehicleNote = document.querySelector('.no-vehicle-note');
  function filterVehicles() {
    if (!airfieldInput) return;
    var selected = airfieldInput.value;
    var visible = 0;
    vehicleRows.forEach(function (row) {
      var input = row.querySelector('input');
      var field = row.getAttribute('data-airfield');
      var hasValue = input && parseInt(input.value, 10) > 0;
      var show = field === '' || field === selected || hasValue;
      row.hidden = !show;
      if (input) input.disabled = !show;
      if (show) visible++;
    });
    if (noVehicleNote) noVehicleNote.hidden = visible > 0;
  }
  if (airfieldInput) {
    filterVehicles();
    airfieldInput.addEventListener('change', function () {
      // Uudella lentopäivällä kentän vaihto lataa lomakkeen uudelleen, jotta tämän päivän
      // olemassa oleva kirjaus kyseisellä kentällä avautuu muokattavaksi.
      if (airfieldInput.hasAttribute('data-new-form')) {
        window.location = '/flight-days/new?airfield=' + encodeURIComponent(airfieldInput.value);
        return;
      }
      filterVehicles();
    });
  }

  // Pilot search filter
  var searchInput = document.getElementById('pilot-search');
  var pilotList = document.getElementById('pilot-list');
  var options = pilotList.querySelectorAll('.pilot-option');

  searchInput.addEventListener('input', function () {
    var query = this.value.toLowerCase().trim();
    options.forEach(function (opt) {
      var name = opt.getAttribute('data-name');
      opt.style.display = (!query || name.indexOf(query) !== -1) ? '' : 'none';
    });
  });

  // Toggle selected class on click
  options.forEach(function (opt) {
    var cb = opt.querySelector('input[type="checkbox"]');
    var towInput = opt.querySelector('.pilot-tow-input');
    cb.addEventListener('change', function () {
      opt.classList.toggle('selected', cb.checked);
      if (towInput) {
        towInput.hidden = !cb.checked;
        if (cb.checked) towInput.focus();
      }
    });

  });

  // Add new pilots
  var container = document.getElementById('new-pilots-container');
  var input = document.getElementById('new-pilot-input');
  var addBtn = document.getElementById('add-pilot-btn');
  var counter = 0;

  function addNewPilot() {
    var name = input.value.trim();
    if (!name) return;

    counter++;
    var row = document.createElement('div');
    row.className = 'new-pilot-tag';
    row.innerHTML =
      '<input type="hidden" name="new_pilot_names[]" value="' + name.replace(/"/g, '&quot;') + '">' +
      '<span>' + name.replace(/</g, '&lt;') + '</span>' +
      '<button type="button" class="remove-pilot" aria-label="Poista">&times;</button>';

    row.querySelector('.remove-pilot').addEventListener('click', function () {
      row.remove();
    });

    container.appendChild(row);
    input.value = '';
    input.focus();
  }

  addBtn.addEventListener('click', addNewPilot);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      addNewPilot();
    }
  });
});
