import { parsePDF } from "../services/initialPdfParsing.js";
import fs from "fs/promises";

const main = async () => {
    try {
        const result = await parsePDF("./tests/rule1.pdf");
        await fs.writeFile(
            "./tests/rule1-extracted.txt",
            result.text,
            "utf-8"
        );
        console.log("Pages:", result.pages);
        console.log("Characters:", result.totalCharacters);
        // console.log("\nExtracted Text:\n", result.text);

    } catch (error) {
        console.error(error.message);
    }
};

main();