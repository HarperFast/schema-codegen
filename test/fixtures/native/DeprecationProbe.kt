package harper.probe

// Client code touching every kind of deprecated member; each line must draw a deprecation warning.
fun deprecationProbe(listing: Listing, place: Place): List<Any?> {
	val clear = setOf(Listing.Patch.Field.name_2)
	return listOf(listing.name, place.zip, listing.legacyCode, clear)
}
