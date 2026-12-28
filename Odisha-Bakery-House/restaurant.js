const RESTAURANT = {
    name:           "Odisha Bakery House",
    prefix:         "Odisha-Bakery-House",
    encKey:         ['ODISHA', 'BAKERY', 'HOUSE'].join('-'),
    logo:           "Odisha-Bakery-House-logo.png",
    mapsUrl:        "https://maps.app.goo.gl/dNtccRdsHJostFGa9",
    wpFallback:     "+917749984274",
    minOrder:       200,
    deliveryCharge: 50,
    etaMinutes:     45
};

function lsKey(key) { return RESTAURANT.prefix + '_' + key; }
