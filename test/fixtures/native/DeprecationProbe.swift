// Client code touching every kind of deprecated member; each line must draw a deprecation warning.
func deprecationProbe(_ listing: Listing, _ place: Place) -> [String?] {
	var patch = Listing.Patch()
	patch.legacyCode = "x"
	patch.clear = [.name]
	var insert = Listing.New(default: 1)
	insert.name = "x"
	_ = listing.`default`
	_ = Listing.fields.createdAt
	return [listing.name, place.zip, listing.legacyCode]
}
