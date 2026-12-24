// Client code that must not compile. Every line marked "error:" must be refused with that text.
import HarperModels

typealias Fields = HarperTableSchema.Fields

struct Condition<Table: HarperRecord> {}

func equals<Table, Value: Equatable>(_ field: Fields<Table>.Field<Value>, _ value: Value) -> Condition<Table> { Condition() }
func query<Table: HarperRecord>(_ table: Table.Type, _ build: (Fields<Table>) -> Condition<Table>) {}

func fieldProbe() {
	query(Order.self) { equals($0.statsu, "open") } // error: has no member 'statsu'
	query(coverage_Customer.self) { equals($0.purchases, []) } // error: has no member 'purchases'
	query(Order.self) { equals($0.amount, "open") } // error: cannot convert
	query(Order.self) { equals($0.id, nil) } // error: 'nil' is not compatible
	query(Order.self) { equals($0.price, 1) } // error: be equivalent
	query(Order.self) { _ in equals(Product.fields.id, "p1") } // error: cannot convert
}
