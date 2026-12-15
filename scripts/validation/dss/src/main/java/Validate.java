import eu.europa.esig.dss.diagnostic.SignatureWrapper;
import eu.europa.esig.dss.model.FileDocument;
import eu.europa.esig.dss.simplereport.SimpleReport;
import eu.europa.esig.dss.spi.DSSUtils;
import eu.europa.esig.dss.spi.validation.CommonCertificateVerifier;
import eu.europa.esig.dss.spi.x509.CommonTrustedCertificateSource;
import eu.europa.esig.dss.validation.SignedDocumentValidator;
import eu.europa.esig.dss.validation.reports.Reports;
import java.io.File;

/**
 * Validates the signatures and document timestamps of a PDF with EU DSS, with
 * no network access. Prints one line for each: kind, indication, subindication
 * and format, separated by tabs.
 *
 * Arguments: the PDF, then the trusted certificates (DER or PEM).
 */
public class Validate {
  public static void main(String[] args) {
    CommonTrustedCertificateSource trusted = new CommonTrustedCertificateSource();

    for (int i = 1; i < args.length; i++) {
      trusted.addCertificate(DSSUtils.loadCertificate(new File(args[i])));
    }

    CommonCertificateVerifier verifier = new CommonCertificateVerifier();

    verifier.setTrustedCertSources(trusted);

    SignedDocumentValidator validator =
        SignedDocumentValidator.fromDocument(new FileDocument(args[0]));

    validator.setCertificateVerifier(verifier);

    Reports reports = validator.validateDocument();
    SimpleReport report = reports.getSimpleReport();

    for (String id : report.getSignatureIdList()) {
      print("signature", report, id, String.valueOf(report.getSignatureFormat(id)));
    }

    for (String id : report.getTimestampIdList()) {
      print("timestamp", report, id, "");
    }

    // Not judged: what EU DSS found, to explain a format that is lower than expected
    for (SignatureWrapper signature : reports.getDiagnosticData().getSignatures()) {
      System.out.println(
          String.join(
              "\t",
              "found",
              "timestamps=" + signature.getTimestampList().size(),
              "documentTimestamps=" + signature.getDocumentTimestamps().size(),
              "revocations=" + signature.foundRevocations().getRelatedRevocationData().size(),
              "orphanRevocations=" + signature.foundRevocations().getOrphanRevocationData().size(),
              "certificates=" + signature.foundCertificates().getRelatedCertificates().size()));
    }

    for (String id : report.getSignatureIdList()) {
      report.getAdESValidationErrors(id).forEach(m -> System.out.println("error\t" + m.getValue()));
      report.getAdESValidationWarnings(id).forEach(m -> System.out.println("warning\t" + m.getValue()));
    }
  }

  private static void print(String kind, SimpleReport report, String id, String format) {
    System.out.println(
        String.join(
            "\t",
            kind,
            String.valueOf(report.getIndication(id)),
            String.valueOf(report.getSubIndication(id)),
            format));
  }
}
