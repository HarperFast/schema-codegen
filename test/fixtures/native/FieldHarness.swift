// A client of the generated module, compiled apart from it by utils/client/native.test.js, so it
// sees only what the module makes public. Takes the path of the package's manifest file; prints
// "PASS <n>" or the failures.
import Foundation
import HarperModels

typealias Fields = HarperTableSchema.Fields

struct Condition<Table: HarperRecord> {
	var attribute: String
	var value: HarperValue
}

func == <Table, Value: Equatable>(field: Fields<Table>.Field<Value>, value: Value) -> Condition<Table> {
	Condition(attribute: field.name, value: value.harperValue)
}

extension HarperRecord {
	static func condition(_ build: (Fields<Self>) -> Condition<Self>) -> [String: HarperValue] {
		let condition = build(fields)
		return [condition.attribute: condition.value]
	}
}

nonisolated(unsafe) var failures: [String] = []
nonisolated(unsafe) var checks = 0

func check(_ condition: Bool, _ message: String, line: Int = #line) {
	checks += 1
	if !condition { failures.append("line \(line): \(message)") }
}

check(Order.condition { $0.status == "open" } == ["status": .string("open")], "a field takes a value of its attribute's type")
check(Order.condition { $0.amount == nil } == ["amount": .null], "an optional attribute's field takes nil")
check(coverage_Customer.condition { $0.visits == 3 } == ["visits": .int(3)], "a Long field takes an integer")
check(coverage_Customer.fields.tree.name == "tree" && coverage_Attachment.fields.file.name == "file", "nested and Blob attributes have fields")
check(Weird.fields.firstName_2.name == "first-name" && Weird.fields.`default`.name == "default" && Weird.fields.o_conn_or__x.name == "o\"conn\\or $x", "fields take the model's property names and keep the attribute's own")
check(Record.condition { $0.fields == "x" } == ["fields": .string("x")] && Record.fields.Field_2.name == "Field" && Record.fields.HarperTable_2.name == "HarperTable", "attributes named like the generated API")
let layout: Fields<Record>.Field<HarperModels.Fields?> = Record.fields.layout
check(layout.name == "layout", "a nested type called Fields is the schema's, not the runtime's")

let file = try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
check(Data(HarperSchema.manifest.utf8) == file, "the manifest's text is the file's")
let manifest = try! JSONSerialization.jsonObject(with: file) as! [String: Any]
check(manifest["hash"] as? String == HarperSchema.manifestHash, "the manifest's hash")
let app: any HarperAppSchema.Type = HarperSchema.self
check(app.manifest == HarperSchema.manifest && app.tables == HarperSchema.tables, "the schema as one value")

if failures.isEmpty {
	print("PASS \(checks)")
} else {
	print(failures.joined(separator: "\n"))
	exit(1)
}
